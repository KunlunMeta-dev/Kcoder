use super::hash::{canonical_package_revision, load_package};
use super::journal::{
    CommitRecord, JournalMove, TransactionPhase, append_commit, read_commits, read_journal,
    write_journal,
};
use super::replace::{remove_tree, rename_new_and_sync};
use super::transaction::{
    SkillStore, file_hash, publish_content_move, publish_metadata_file, revision_at_relative,
};
use super::{SkillRevision, SkillStoreCommitStatus, SkillStoreDiagnostic, SkillStoreError};
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub(crate) fn needs_recovery(store: &SkillStore) -> Result<bool, SkillStoreError> {
    let transactions = store.layout.transactions();
    if !transactions.is_dir() {
        return Ok(false);
    }
    for entry in fs::read_dir(&transactions)
        .map_err(|error| SkillStoreError::io("checking skill transactions", error))?
    {
        let entry =
            entry.map_err(|error| SkillStoreError::io("checking skill transaction", error))?;
        if entry.path().join("journal.json").is_file() {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn inspect(store: &SkillStore) -> Result<super::SkillStoreInspection, SkillStoreError> {
    let mut report = super::SkillStoreInspection {
        root: store.layout.root.clone(),
        lock_path: store.layout.lock.clone(),
        lock_available: true,
        pending_transactions: Vec::new(),
        orphan_paths: Vec::new(),
        last_commit_generation: None,
        state_generation: None,
        diagnostics: Vec::new(),
    };
    if !store.layout.root.exists() {
        return Ok(report);
    }
    let _lock = match super::lock::StoreLock::shared_existing(&store.layout) {
        Ok(lock) => lock,
        Err(SkillStoreError::Busy { .. }) => {
            report.lock_available = false;
            return Ok(report);
        }
        Err(error) => return Err(error),
    };

    match read_commits(&store.layout, false) {
        Ok(commits) => {
            report.last_commit_generation = commits.last().map(|record| record.generation);
            diagnose_external_drift(store, &commits, &mut report.diagnostics)?;
        }
        Err(error) => report
            .diagnostics
            .push(SkillStoreDiagnostic::CommitLogCorrupt {
                reason: error.to_string(),
            }),
    }
    match super::metadata::load_state(&store.layout) {
        Ok(state) if store.layout.state().exists() => {
            report.state_generation = Some(state.generation);
        }
        Ok(_) => {}
        Err(error) => report
            .diagnostics
            .push(SkillStoreDiagnostic::CommitLogCorrupt {
                reason: error.to_string(),
            }),
    }

    let transactions = store.layout.transactions();
    if transactions.is_dir() {
        let mut entries = fs::read_dir(&transactions)
            .map_err(|error| SkillStoreError::io("inspecting transactions", error))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| SkillStoreError::io("inspecting transaction entry", error))?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            if !entry
                .file_type()
                .map_err(|error| SkillStoreError::io("inspecting transaction type", error))?
                .is_dir()
            {
                continue;
            }
            let transaction_id = entry.file_name().to_string_lossy().into_owned();
            let journal = entry.path().join("journal.json");
            if !journal.is_file() {
                report.orphan_paths.push(
                    entry
                        .path()
                        .strip_prefix(&store.layout.root)
                        .unwrap_or(&entry.path())
                        .to_path_buf(),
                );
                report
                    .diagnostics
                    .push(SkillStoreDiagnostic::OrphanTransaction { transaction_id });
                continue;
            }
            match read_journal(&journal) {
                Ok(journal) => report
                    .pending_transactions
                    .push(super::PendingSkillTransaction {
                        transaction_id: journal.transaction_id,
                        operation_id: Some(journal.operation_id),
                        phase: format!("{:?}", journal.phase).to_ascii_lowercase(),
                    }),
                Err(error) => report
                    .diagnostics
                    .push(SkillStoreDiagnostic::CorruptTransaction {
                        transaction_id,
                        reason: error.to_string(),
                    }),
            }
        }
    }

    for entry in fs::read_dir(&store.layout.root)
        .map_err(|error| SkillStoreError::io("inspecting skill root", error))?
    {
        let entry = entry.map_err(|error| SkillStoreError::io("inspecting skill entry", error))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".installing-")
            || name.starts_with(".replacing-")
            || name.ends_with(".tmp")
            || name.contains(".tmp-")
        {
            report.orphan_paths.push(PathBuf::from(name));
        }
    }
    inspect_provenance_revisions(store, &mut report.diagnostics)?;
    let reload_pending = store.layout.root.join(super::layout::RELOAD_PENDING_FILE);
    if reload_pending.is_file()
        && let Ok(value) = serde_json::from_slice::<serde_json::Value>(
            &fs::read(&reload_pending).unwrap_or_default(),
        )
        && let Some(transaction_id) = value
            .get("transaction_id")
            .and_then(serde_json::Value::as_str)
    {
        report
            .diagnostics
            .push(SkillStoreDiagnostic::ReloadPending {
                transaction_id: transaction_id.to_string(),
            });
    }
    report.orphan_paths.sort();
    report.orphan_paths.dedup();
    Ok(report)
}

fn inspect_provenance_revisions(
    store: &SkillStore,
    diagnostics: &mut Vec<SkillStoreDiagnostic>,
) -> Result<(), SkillStoreError> {
    let path = store.layout.root.join(super::layout::PROVENANCE_FILE);
    if !path.is_file() {
        return Ok(());
    }
    let value: serde_json::Value = serde_json::from_slice(
        &fs::read(&path)
            .map_err(|error| SkillStoreError::io("reading provenance for inspection", error))?,
    )
    .map_err(|error| SkillStoreError::serialization("inspecting provenance", error))?;
    let Some(skills) = value.get("skills").and_then(serde_json::Value::as_object) else {
        return Ok(());
    };
    for (name, record) in skills {
        let Some(expected) = record
            .get("revision_sha256")
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        let actual = revision_at_relative(&store.layout, std::path::Path::new(name), name)?;
        if actual.as_ref().map(|revision| revision.as_str()) != Some(expected) {
            diagnostics.push(SkillStoreDiagnostic::ProvenanceRevisionMismatch {
                skill: name.clone(),
            });
        }
    }
    Ok(())
}

pub(crate) fn recover_locked(
    store: &SkillStore,
) -> Result<Vec<SkillStoreDiagnostic>, SkillStoreError> {
    let mut diagnostics = Vec::new();
    let transactions = store.layout.transactions();
    let repair_truncated_tail = commit_ready_journal_exists(&transactions)?;
    let commits = read_commits(&store.layout, repair_truncated_tail)?;
    if !transactions.exists() {
        diagnose_external_drift(store, &commits, &mut diagnostics)?;
        return Ok(diagnostics);
    }
    let mut entries = fs::read_dir(&transactions)
        .map_err(|error| SkillStoreError::io("reading skill transactions", error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| SkillStoreError::io("reading skill transaction entry", error))?;
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let transaction_dir = entry.path();
        if !entry
            .file_type()
            .map_err(|error| SkillStoreError::io("reading transaction file type", error))?
            .is_dir()
        {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        let journal_path = transaction_dir.join("journal.json");
        if !journal_path.exists() {
            diagnostics.push(SkillStoreDiagnostic::OrphanTransaction { transaction_id: id });
            continue;
        }
        let mut journal =
            read_journal(&journal_path).map_err(|error| SkillStoreError::RecoveryRequired {
                transaction_id: id.clone(),
                reason: error.to_string(),
            })?;
        if journal.transaction_id != id {
            return Err(SkillStoreError::RecoveryRequired {
                transaction_id: id,
                reason: "journal transaction id does not match its directory".to_string(),
            });
        }

        if commits
            .iter()
            .any(|record| record.transaction_id == journal.transaction_id)
        {
            verify_after_images(store, &journal, &mut diagnostics)?;
            if journal.phase != TransactionPhase::Cleaned {
                journal.phase = TransactionPhase::Committed;
                write_journal(&transaction_dir, &journal)?;
            }
            store.hit("before_recovery_cleanup")?;
            remove_tree(&transaction_dir)?;
            diagnostics.push(SkillStoreDiagnostic::Recovered {
                transaction_id: journal.transaction_id,
            });
            continue;
        }

        match journal.phase {
            TransactionPhase::Prepared => {
                verify_before_images(store, &journal)?;
                journal.transition(TransactionPhase::Prepared, TransactionPhase::Aborted)?;
                write_journal(&transaction_dir, &journal)?;
                remove_tree(&transaction_dir)?;
            }
            TransactionPhase::Publishing => {
                for item in journal.moves.iter().filter(|item| item.published) {
                    // Older binaries could leave a published flag behind after a rollback.
                    if rollback_revision(store.root(), &item.live, &item.name)?
                        != item.after_revision
                    {
                        return Err(rollback_required(
                            &journal.transaction_id,
                            format!(
                                "published path '{}' no longer matches its after-image",
                                item.live.display()
                            ),
                        ));
                    }
                }
                for index in 0..journal.moves.len() {
                    if journal.moves[index].published {
                        continue;
                    }
                    if let Err(error) =
                        publish_content_move(&store.layout, &mut journal, index, None)
                    {
                        if is_windows_sharing_error(&error) {
                            return Err(error);
                        }
                        if let Err(rollback_error) =
                            rollback_content(store, &transaction_dir, &mut journal)
                        {
                            tracing::warn!(
                                target: "kcoder_skill_store",
                                transaction_id = %journal.transaction_id,
                                error = %rollback_error,
                                "skill transaction rollback stopped"
                            );
                            return Err(error);
                        }
                        journal.phase = TransactionPhase::Aborted;
                        write_journal(&transaction_dir, &journal)?;
                        remove_tree(&transaction_dir)?;
                        diagnostics.push(SkillStoreDiagnostic::Recovered {
                            transaction_id: journal.transaction_id.clone(),
                        });
                        break;
                    }
                    write_journal(&transaction_dir, &journal)?;
                }
                if journal.phase == TransactionPhase::Aborted {
                    continue;
                }
                journal.transition(
                    TransactionPhase::Publishing,
                    TransactionPhase::ContentPublished,
                )?;
                write_journal(&transaction_dir, &journal)?;
                finish_after_content(store, &transaction_dir, &mut journal)?;
                diagnostics.push(SkillStoreDiagnostic::Recovered {
                    transaction_id: journal.transaction_id.clone(),
                });
            }
            TransactionPhase::ContentPublished => {
                finish_after_content(store, &transaction_dir, &mut journal)?;
                diagnostics.push(SkillStoreDiagnostic::Recovered {
                    transaction_id: journal.transaction_id.clone(),
                });
            }
            TransactionPhase::MetadataPublished => {
                finish_commit(store, &transaction_dir, &mut journal)?;
                diagnostics.push(SkillStoreDiagnostic::Recovered {
                    transaction_id: journal.transaction_id.clone(),
                });
            }
            TransactionPhase::Committed | TransactionPhase::Cleaned => {
                verify_after_images(store, &journal, &mut diagnostics)?;
                remove_tree(&transaction_dir)?;
            }
            TransactionPhase::Aborted => {
                remove_tree(&transaction_dir)?;
            }
        }
    }
    let commits = read_commits(&store.layout, false)?;
    diagnose_external_drift(store, &commits, &mut diagnostics)?;
    Ok(diagnostics)
}

fn is_windows_sharing_error(error: &SkillStoreError) -> bool {
    cfg!(windows)
        && matches!(error, SkillStoreError::Io { source, .. }
            if matches!(source.raw_os_error(), Some(5 | 32 | 33)))
}

fn rollback_content(
    store: &SkillStore,
    transaction_dir: &Path,
    journal: &mut super::journal::TransactionJournal,
) -> Result<(), SkillStoreError> {
    // Validate the complete rollback before touching any live directory.
    let plan = journal
        .moves
        .iter()
        .map(|item| rollback_action(store, &journal.transaction_id, item))
        .collect::<Result<Vec<_>, _>>()?;

    // An interrupted rollback must not leave any changed item marked published.
    let mut checkpoint_changed = false;
    for (item, action) in journal.moves.iter_mut().zip(&plan) {
        if item.published && *action != RollbackAction::Keep {
            item.published = false;
            checkpoint_changed = true;
        }
    }
    if checkpoint_changed {
        write_journal(transaction_dir, journal)?;
    }

    for (item, expected) in journal.moves.iter().zip(plan).rev() {
        if expected == RollbackAction::Keep {
            continue;
        }
        let action = rollback_action(store, &journal.transaction_id, item)?;
        if action != expected {
            return Err(rollback_plan_changed(&journal.transaction_id, item));
        }
        let RollbackAction::Change { staged, before } = action else {
            continue;
        };
        let live = store.root().join(&item.live);
        if let Some(staged) = &staged {
            // Preserve the verified after-image for the next recovery attempt.
            rename_new_and_sync(&live, &store.root().join(staged))?;
            if rollback_revision(store.root(), staged, &item.name)? != item.after_revision {
                return Err(rollback_plan_changed(&journal.transaction_id, item));
            }
            store.hit("rollback_after_image_restaged")?;
        }
        if let Some(before) = before {
            let action = rollback_action(store, &journal.transaction_id, item)?;
            if action
                != (RollbackAction::Change {
                    staged: None,
                    before: Some(before.clone()),
                })
            {
                return Err(rollback_plan_changed(&journal.transaction_id, item));
            }
            rename_new_and_sync(&store.root().join(before), &live)?;
            store.hit("rollback_before_image_restored")?;
        }
        if rollback_revision(store.root(), &item.live, &item.name)? != item.before_revision {
            return Err(rollback_plan_changed(&journal.transaction_id, item));
        }
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
enum RollbackAction {
    Keep,
    Change {
        staged: Option<PathBuf>,
        before: Option<PathBuf>,
    },
}

fn rollback_action(
    store: &SkillStore,
    transaction_id: &str,
    item: &JournalMove,
) -> Result<RollbackAction, SkillStoreError> {
    let current = rollback_revision(store.root(), &item.live, &item.name)?;
    let staged_revision = item
        .staged
        .as_deref()
        .map(|path| rollback_revision(store.root(), path, &item.name))
        .transpose()?
        .flatten();
    if staged_revision.is_some() && staged_revision != item.after_revision {
        return Err(rollback_required(
            transaction_id,
            format!(
                "rollback staged image for '{}' changed",
                item.live.display()
            ),
        ));
    }
    if current == item.before_revision {
        return Ok(RollbackAction::Keep);
    }
    if current.is_some() && current != item.after_revision {
        return Err(rollback_required(
            transaction_id,
            format!(
                "rollback found unknown content at '{}'",
                item.live.display()
            ),
        ));
    }
    let staged = if current.is_some() {
        let staged = item.staged.as_deref().ok_or_else(|| {
            rollback_required(
                transaction_id,
                format!("rollback has no staged path for '{}'", item.live.display()),
            )
        })?;
        if staged_revision.is_some() {
            return Err(rollback_required(
                transaction_id,
                format!("rollback staged path '{}' is occupied", staged.display()),
            ));
        }
        Some(staged.to_path_buf())
    } else {
        None
    };
    let before = if let Some(expected) = &item.before_revision {
        let before = item.before_image.as_deref().ok_or_else(|| {
            rollback_required(
                transaction_id,
                format!("rollback has no before path for '{}'", item.live.display()),
            )
        })?;
        if rollback_revision(store.root(), before, &item.name)?.as_ref() != Some(expected) {
            return Err(rollback_required(
                transaction_id,
                format!(
                    "rollback before-image '{}' is missing or corrupt",
                    before.display()
                ),
            ));
        }
        Some(before.to_path_buf())
    } else {
        None
    };
    Ok(RollbackAction::Change { staged, before })
}

fn rollback_plan_changed(transaction_id: &str, item: &JournalMove) -> SkillStoreError {
    rollback_required(
        transaction_id,
        format!("rollback plan changed at '{}'", item.live.display()),
    )
}

fn rollback_required(transaction_id: &str, reason: String) -> SkillStoreError {
    SkillStoreError::RecoveryRequired {
        transaction_id: transaction_id.to_string(),
        reason,
    }
}

fn rollback_revision(
    root: &Path,
    relative: &Path,
    name: &str,
) -> Result<Option<SkillRevision>, SkillStoreError> {
    if !rollback_directory_exists(root, relative)? {
        return Ok(None);
    }
    canonical_package_revision(&load_package(&root.join(relative), name)?).map(Some)
}

fn rollback_directory_exists(root: &Path, relative: &Path) -> Result<bool, SkillStoreError> {
    let mut path = root.to_path_buf();
    for component in relative.components() {
        path.push(component);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => {
                return Err(SkillStoreError::io(
                    format!("inspecting rollback path {}", path.display()),
                    error,
                ));
            }
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(SkillStoreError::UnsupportedFileType(path));
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(SkillStoreError::UnsupportedFileType(path));
            }
        }
    }
    Ok(true)
}

fn commit_ready_journal_exists(transactions: &std::path::Path) -> Result<bool, SkillStoreError> {
    if !transactions.exists() {
        return Ok(false);
    }
    for entry in fs::read_dir(transactions)
        .map_err(|error| SkillStoreError::io("reading transaction directory", error))?
    {
        let entry =
            entry.map_err(|error| SkillStoreError::io("reading transaction entry", error))?;
        let journal = entry.path().join("journal.json");
        if !journal.is_file() {
            continue;
        }
        let Ok(journal) = read_journal(&journal) else {
            continue;
        };
        if matches!(
            journal.phase,
            TransactionPhase::MetadataPublished
                | TransactionPhase::Committed
                | TransactionPhase::Cleaned
        ) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn diagnose_external_drift(
    store: &SkillStore,
    commits: &[CommitRecord],
    diagnostics: &mut Vec<SkillStoreDiagnostic>,
) -> Result<(), SkillStoreError> {
    let mut expected = BTreeMap::new();
    for record in commits {
        for revision in &record.after {
            expected.insert(revision.name.clone(), revision.revision.clone());
        }
    }
    for (name, expected_revision) in expected {
        let relative = std::path::Path::new(&name);
        let actual = match revision_at_relative(&store.layout, relative, &name) {
            Ok(actual) => actual,
            Err(_) => {
                diagnostics.push(SkillStoreDiagnostic::ExternalDrift {
                    skill: name.clone(),
                });
                continue;
            }
        };
        if actual == expected_revision {
            continue;
        }
        if actual.is_some() {
            let package = super::hash::load_package(&store.layout.root.join(&name), &name)?;
            if super::hash::validate_package(&package).is_err() {
                diagnostics.push(SkillStoreDiagnostic::ExternalDrift {
                    skill: name.clone(),
                });
                continue;
            }
        }
        if !diagnostics.iter().any(|diagnostic| {
            matches!(diagnostic, SkillStoreDiagnostic::ExternalDrift { skill } if skill == &name)
        }) {
            diagnostics.push(SkillStoreDiagnostic::ExternalDrift { skill: name });
        }
    }
    Ok(())
}

fn finish_after_content(
    store: &SkillStore,
    transaction_dir: &std::path::Path,
    journal: &mut super::journal::TransactionJournal,
) -> Result<(), SkillStoreError> {
    let _usage_lock = if journal
        .metadata_files
        .iter()
        .any(|item| item.live == std::path::Path::new(super::layout::USAGE_FILE))
    {
        Some(super::lock::StoreLock::usage(
            &store.layout,
            store.lock_timeout,
        )?)
    } else {
        None
    };
    for index in 0..journal.metadata_files.len() {
        if journal.metadata_files[index].live == std::path::Path::new(super::layout::USAGE_FILE) {
            merge_latest_usage_counters(store, journal, index)?;
            journal.metadata_files[index].published = false;
            write_journal(transaction_dir, journal)?;
        }
        publish_metadata_file(
            &store.layout,
            journal,
            index,
            &journal.transaction_id.clone(),
        )?;
        write_journal(transaction_dir, journal)?;
    }
    journal.transition(
        TransactionPhase::ContentPublished,
        TransactionPhase::MetadataPublished,
    )?;
    write_journal(transaction_dir, journal)?;
    finish_commit(store, transaction_dir, journal)
}

fn merge_latest_usage_counters(
    store: &SkillStore,
    journal: &mut super::journal::TransactionJournal,
    index: usize,
) -> Result<(), SkillStoreError> {
    let item = journal.metadata_files.get(index).cloned().ok_or_else(|| {
        SkillStoreError::JournalCorrupt(format!("missing usage metadata index {index}"))
    })?;
    let staged_path = store.layout.root.join(&item.staged);
    let live_path = store.layout.root.join(&item.live);
    if !live_path.is_file() {
        return Ok(());
    }
    let mut staged: serde_json::Value = serde_json::from_slice(
        &fs::read(&staged_path)
            .map_err(|error| SkillStoreError::io("reading staged usage metadata", error))?,
    )
    .map_err(|error| SkillStoreError::serialization("parsing staged usage metadata", error))?;
    let live: serde_json::Value = serde_json::from_slice(
        &fs::read(&live_path)
            .map_err(|error| SkillStoreError::io("reading current usage metadata", error))?,
    )
    .map_err(|error| SkillStoreError::serialization("parsing current usage metadata", error))?;
    let staged_skills = staged
        .get_mut("skills")
        .and_then(serde_json::Value::as_object_mut)
        .ok_or_else(|| SkillStoreError::JournalCorrupt("staged usage has no skills".to_string()))?;
    let live_skills = live
        .get("skills")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| {
            SkillStoreError::JournalCorrupt("current usage has no skills".to_string())
        })?;
    for (name, live_record) in live_skills {
        let staged_record = staged_skills
            .entry(name.clone())
            .or_insert_with(|| live_record.clone());
        let Some(staged_record) = staged_record.as_object_mut() else {
            continue;
        };
        let Some(live_record) = live_record.as_object() else {
            continue;
        };
        for field in ["view_count", "use_count"] {
            let current = live_record.get(field).and_then(serde_json::Value::as_u64);
            let staged = staged_record.get(field).and_then(serde_json::Value::as_u64);
            if current > staged {
                staged_record.insert(field.to_string(), serde_json::Value::from(current.unwrap()));
            }
        }
        for field in ["last_viewed_at", "last_used_at"] {
            let current = live_record.get(field).and_then(serde_json::Value::as_str);
            let staged = staged_record.get(field).and_then(serde_json::Value::as_str);
            if current > staged {
                staged_record.insert(
                    field.to_string(),
                    serde_json::Value::String(current.unwrap().to_string()),
                );
            }
        }
    }
    let bytes = serde_json::to_vec_pretty(&staged).map_err(|error| {
        SkillStoreError::serialization("serializing merged usage metadata", error)
    })?;
    super::replace::atomic_write(&staged_path, &bytes, &journal.transaction_id)?;
    journal.metadata_files[index].after_sha256 = super::journal::sha256(&bytes);
    Ok(())
}

fn finish_commit(
    store: &SkillStore,
    transaction_dir: &std::path::Path,
    journal: &mut super::journal::TransactionJournal,
) -> Result<(), SkillStoreError> {
    verify_after_images(store, journal, &mut Vec::new())?;
    let record = CommitRecord::from_journal(journal, SkillStoreCommitStatus::Committed);
    append_commit(&store.layout, &record)?;
    journal.transition(
        TransactionPhase::MetadataPublished,
        TransactionPhase::Committed,
    )?;
    write_journal(transaction_dir, journal)?;
    remove_tree(transaction_dir)
}

fn verify_before_images(
    store: &SkillStore,
    journal: &super::journal::TransactionJournal,
) -> Result<(), SkillStoreError> {
    for item in &journal.moves {
        let current = revision_at_relative(&store.layout, &item.live, &item.name)?;
        if current != item.before_revision {
            return Err(SkillStoreError::RecoveryRequired {
                transaction_id: journal.transaction_id.clone(),
                reason: format!(
                    "prepared transaction observed drift at '{}'",
                    item.live.display()
                ),
            });
        }
    }
    Ok(())
}

fn verify_after_images(
    store: &SkillStore,
    journal: &super::journal::TransactionJournal,
    diagnostics: &mut Vec<SkillStoreDiagnostic>,
) -> Result<(), SkillStoreError> {
    for item in &journal.moves {
        let current = revision_at_relative(&store.layout, &item.live, &item.name)?;
        if current != item.after_revision {
            if item.live.components().count() == 1 {
                diagnostics.push(SkillStoreDiagnostic::ExternalDrift {
                    skill: item.name.clone(),
                });
                continue;
            }
            return Err(SkillStoreError::RecoveryRequired {
                transaction_id: journal.transaction_id.clone(),
                reason: format!("committed archive path '{}' drifted", item.live.display()),
            });
        }
    }
    for item in &journal.metadata_files {
        if item.live == std::path::Path::new(super::layout::USAGE_FILE) {
            let bytes = fs::read(store.layout.root.join(&item.live))
                .map_err(|error| SkillStoreError::io("reading committed usage metadata", error))?;
            let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|error| {
                SkillStoreError::serialization("parsing committed usage metadata", error)
            })?;
            if !value
                .get("skills")
                .is_some_and(serde_json::Value::is_object)
            {
                return Err(SkillStoreError::RecoveryRequired {
                    transaction_id: journal.transaction_id.clone(),
                    reason: "committed usage metadata has no skills object".to_string(),
                });
            }
            continue;
        }
        if file_hash(&store.layout.root.join(&item.live))?.as_deref() != Some(&item.after_sha256) {
            return Err(SkillStoreError::RecoveryRequired {
                transaction_id: journal.transaction_id.clone(),
                reason: format!("committed metadata '{}' drifted", item.live.display()),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn rollback_revision_distinguishes_missing_packages_from_invalid_objects() {
        let temp = TempDir::new().unwrap();
        let root = temp.path();
        let path = Path::new("demo");
        assert_eq!(rollback_revision(root, path, "demo").unwrap(), None);

        fs::write(root.join(path), b"ordinary file").unwrap();
        assert!(matches!(
            rollback_revision(root, path, "demo"),
            Err(SkillStoreError::UnsupportedFileType(_))
        ));
        assert!(rollback_revision(root, &path.join("absent"), "demo").is_err());

        fs::remove_file(root.join(path)).unwrap();
        fs::create_dir(root.join(path)).unwrap();
        assert!(matches!(
            rollback_revision(root, path, "demo"),
            Err(SkillStoreError::InvalidPackage(_))
        ));
    }

    #[test]
    fn inspection_of_missing_store_is_read_only() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("missing/skills");
        let store = SkillStore::open(&root).unwrap();
        let report = store.inspect().unwrap();
        assert!(report.lock_available);
        assert!(report.pending_transactions.is_empty());
        assert!(!root.exists());
        assert!(!report.lock_path.exists());
    }

    #[test]
    fn inspection_reports_busy_lock_without_waiting() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("skills");
        super::super::replace::create_store_dir(&root).unwrap();
        let store = SkillStore::open(&root).unwrap();
        let _held = super::super::lock::StoreLock::exclusive(
            &store.layout,
            super::super::lock::DEFAULT_LOCK_TIMEOUT,
        )
        .unwrap();
        let report = store.inspect().unwrap();
        assert!(!report.lock_available);
    }

    #[test]
    fn inspection_reports_and_clears_reload_pending_marker() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("skills");
        let store = SkillStore::open(&root).unwrap();
        super::super::replace::create_store_dir(&root).unwrap();
        let transaction_id = format!("skill-txn-{}", uuid::Uuid::new_v4());
        store.record_reload_status(&transaction_id, false).unwrap();
        assert!(
            store
                .inspect()
                .unwrap()
                .diagnostics
                .iter()
                .any(|diagnostic| {
                    matches!(
                        diagnostic,
                        SkillStoreDiagnostic::ReloadPending { transaction_id: found }
                            if found == &transaction_id
                    )
                })
        );
        store.record_reload_status(&transaction_id, true).unwrap();
        assert!(
            !store
                .inspect()
                .unwrap()
                .diagnostics
                .iter()
                .any(|diagnostic| matches!(diagnostic, SkillStoreDiagnostic::ReloadPending { .. }))
        );
    }
}
