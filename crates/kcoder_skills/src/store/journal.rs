use super::layout::StoreLayout;
use super::replace::{append_and_sync, atomic_write, open_log_file};
use super::{
    NamedSkillRevision, SkillCommitReceipt, SkillMutationActor, SkillOperationKind,
    SkillStoreCommitStatus, SkillStoreError,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) const JOURNAL_SCHEMA: &str = "kcoder.skill-transaction/1";
const COMMIT_SCHEMA: &str = "kcoder.skill-commit/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TransactionPhase {
    Prepared,
    Publishing,
    ContentPublished,
    MetadataPublished,
    Committed,
    Cleaned,
    Aborted,
}

impl TransactionPhase {
    fn rank(self) -> u8 {
        match self {
            Self::Prepared => 0,
            Self::Publishing => 1,
            Self::ContentPublished => 2,
            Self::MetadataPublished => 3,
            Self::Committed => 4,
            Self::Cleaned => 5,
            Self::Aborted => 6,
        }
    }

    pub(crate) fn may_transition_to(self, next: Self) -> bool {
        matches!((self, next), (Self::Prepared, Self::Aborted))
            || (self != Self::Aborted && next != Self::Aborted && next.rank() == self.rank() + 1)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct JournalMove {
    pub(crate) name: String,
    pub(crate) live: PathBuf,
    pub(crate) staged: Option<PathBuf>,
    pub(crate) before_image: Option<PathBuf>,
    pub(crate) before_revision: Option<super::SkillRevision>,
    pub(crate) after_revision: Option<super::SkillRevision>,
    #[serde(default)]
    pub(crate) published: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct JournalMetadataFile {
    pub(crate) live: PathBuf,
    pub(crate) staged: PathBuf,
    pub(crate) before_image: Option<PathBuf>,
    pub(crate) before_sha256: Option<String>,
    pub(crate) after_sha256: String,
    #[serde(default)]
    pub(crate) published: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct TransactionJournal {
    pub(crate) schema: String,
    pub(crate) transaction_id: String,
    pub(crate) operation_id: String,
    pub(crate) phase: TransactionPhase,
    pub(crate) generation_before: u64,
    pub(crate) generation_after: u64,
    pub(crate) operation: SkillOperationKind,
    pub(crate) actor: SkillMutationActor,
    pub(crate) before: Vec<NamedSkillRevision>,
    pub(crate) after: Vec<NamedSkillRevision>,
    pub(crate) changed_paths: Vec<PathBuf>,
    pub(crate) moves: Vec<JournalMove>,
    pub(crate) metadata_files: Vec<JournalMetadataFile>,
}

impl TransactionJournal {
    pub(crate) fn transition(
        &mut self,
        expected: TransactionPhase,
        next: TransactionPhase,
    ) -> Result<(), SkillStoreError> {
        if self.phase != expected || !expected.may_transition_to(next) {
            return Err(SkillStoreError::JournalCorrupt(format!(
                "invalid phase transition {:?} -> {:?}; current phase is {:?}",
                expected, next, self.phase
            )));
        }
        self.phase = next;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CheckedRecord<T> {
    length: usize,
    checksum: String,
    payload: T,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct CommitRecord {
    pub(crate) schema: String,
    pub(crate) transaction_id: String,
    pub(crate) operation_id: String,
    pub(crate) generation: u64,
    pub(crate) operation: SkillOperationKind,
    pub(crate) actor: SkillMutationActor,
    pub(crate) before: Vec<NamedSkillRevision>,
    pub(crate) after: Vec<NamedSkillRevision>,
    pub(crate) changed_paths: Vec<PathBuf>,
    pub(crate) committed_at: DateTime<Utc>,
    pub(crate) status: SkillStoreCommitStatus,
    pub(crate) journal_schema: String,
}

impl CommitRecord {
    pub(crate) fn from_journal(
        journal: &TransactionJournal,
        status: SkillStoreCommitStatus,
    ) -> Self {
        Self {
            schema: COMMIT_SCHEMA.to_string(),
            transaction_id: journal.transaction_id.clone(),
            operation_id: journal.operation_id.clone(),
            generation: journal.generation_after,
            operation: journal.operation.clone(),
            actor: bounded_actor(&journal.actor),
            before: journal.before.clone(),
            after: journal.after.clone(),
            changed_paths: journal.changed_paths.clone(),
            committed_at: Utc::now(),
            status,
            journal_schema: journal.schema.clone(),
        }
    }

    pub(crate) fn receipt(&self) -> SkillCommitReceipt {
        SkillCommitReceipt {
            transaction_id: self.transaction_id.clone(),
            operation_id: self.operation_id.clone(),
            generation: self.generation,
            status: self.status,
            before: self.before.clone(),
            after: self.after.clone(),
            changed_paths: self.changed_paths.clone(),
        }
    }
}

pub(crate) fn write_journal(
    transaction_dir: &Path,
    journal: &TransactionJournal,
) -> Result<(), SkillStoreError> {
    validate_journal(journal)?;
    let checked = checked_record(journal)?;
    let bytes = serde_json::to_vec_pretty(&checked)
        .map_err(|error| SkillStoreError::serialization("serializing journal", error))?;
    atomic_write(
        &transaction_dir.join("journal.json"),
        &bytes,
        &journal.transaction_id,
    )
}

pub(crate) fn read_journal(path: &Path) -> Result<TransactionJournal, SkillStoreError> {
    let mut file = open_log_file(path, false)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|error| SkillStoreError::io(format!("reading {}", path.display()), error))?;
    let checked: CheckedRecord<TransactionJournal> = serde_json::from_slice(&bytes)
        .map_err(|error| SkillStoreError::serialization("parsing journal", error))?;
    verify_checked(&checked)?;
    validate_journal(&checked.payload)?;
    Ok(checked.payload)
}

pub(crate) fn read_commits(
    layout: &StoreLayout,
    repair_truncated_tail: bool,
) -> Result<Vec<CommitRecord>, SkillStoreError> {
    Ok(read_index(layout, repair_truncated_tail, None)?.records)
}

#[derive(Default)]
struct CommitIndex {
    bytes: Vec<u8>,
    records: Vec<CommitRecord>,
    transactions: BTreeMap<String, usize>,
    operations: BTreeMap<String, usize>,
}

impl CommitIndex {
    fn operation(&self, id: &str) -> Option<&CommitRecord> {
        self.operations.get(id).map(|slot| &self.records[*slot])
    }
}

// At most one decoded log per process. Readers take the slot only while
// swapping the value. Contention, oversized logs and other roots fall back to
// normal validation. No handle, lock or authorization crosses a request.
static LAST_LOG: Mutex<Option<(PathBuf, CommitIndex)>> = Mutex::new(None);
const MAX_REUSED_BYTES: usize = 4 * 1024 * 1024;
const MAX_REUSED_RECORDS: usize = 4096;

#[cfg(test)]
thread_local! {
    static DECODED_RECORDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn with_current_index<T>(
    layout: &StoreLayout,
    select: impl FnOnce(&CommitIndex) -> T,
) -> Result<T, SkillStoreError> {
    let previous = LAST_LOG.try_lock().ok().and_then(|mut slot| {
        slot.take_if(|(root, _)| *root == layout.root)
            .map(|(_, index)| index)
    });
    let current = read_index(layout, false, previous)?;
    let selected = select(&current);
    if current.bytes.len() <= MAX_REUSED_BYTES
        && current.records.len() <= MAX_REUSED_RECORDS
        && current.bytes.ends_with(b"\n")
        && let Ok(mut slot) = LAST_LOG.try_lock()
    {
        *slot = Some((layout.root.clone(), current));
    }
    Ok(selected)
}

fn read_index(
    layout: &StoreLayout,
    repair_truncated_tail: bool,
    previous: Option<CommitIndex>,
) -> Result<CommitIndex, SkillStoreError> {
    let path = layout.commits();
    let mut file = match open_log_file(&path, false) {
        Ok(file) => file,
        Err(SkillStoreError::Io { source, .. })
            if source.kind() == std::io::ErrorKind::NotFound =>
        {
            return Ok(CommitIndex::default());
        }
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|error| SkillStoreError::io("reading skill commit log", error))?;
    // Reopen through the ordinary no-follow path under the caller's lock and
    // compare every byte. Only a complete, identical prefix can be reused.
    let mut index = previous
        .filter(|old| old.bytes.ends_with(b"\n") && bytes.starts_with(&old.bytes))
        .unwrap_or_default();
    let mut offset = index.bytes.len();
    for segment in bytes[offset..].split_inclusive(|byte| *byte == b'\n') {
        let complete = segment.ends_with(b"\n");
        let line = segment.strip_suffix(b"\n").unwrap_or(segment);
        if line.is_empty() {
            offset += segment.len();
            continue;
        }
        #[cfg(test)]
        DECODED_RECORDS.set(DECODED_RECORDS.get() + 1);
        let parsed = serde_json::from_slice::<CheckedRecord<CommitRecord>>(line)
            .map_err(|error| error.to_string())
            .and_then(|record| {
                verify_checked(&record)
                    .map(|_| record.payload)
                    .map_err(|error| error.to_string())
            });
        match parsed {
            Ok(record) => {
                if record.schema != COMMIT_SCHEMA || record.journal_schema != JOURNAL_SCHEMA {
                    return Err(SkillStoreError::JournalCorrupt(
                        "commit record uses an unsupported schema".to_string(),
                    ));
                }
                if index
                    .transactions
                    .insert(record.transaction_id.clone(), index.records.len())
                    .is_some()
                    || index
                        .operations
                        .insert(record.operation_id.clone(), index.records.len())
                        .is_some()
                {
                    return Err(SkillStoreError::JournalCorrupt(
                        "commit log contains duplicate transaction or operation id".to_string(),
                    ));
                }
                index.records.push(record);
            }
            Err(_message) if !complete && repair_truncated_tail => {
                // Repair the exact no-follow handle that supplied the parsed bytes.
                file.set_len(offset as u64)
                    .map_err(|error| SkillStoreError::io("truncating commit log tail", error))?;
                file.sync_all()
                    .map_err(|error| SkillStoreError::io("syncing repaired commit log", error))?;
                break;
            }
            Err(message) => {
                return Err(SkillStoreError::JournalCorrupt(format!(
                    "invalid commit record at byte {offset}: {message}"
                )));
            }
        }
        offset += segment.len();
    }
    bytes.truncate(offset);
    index.bytes = bytes;
    Ok(index)
}

pub(crate) fn append_commit(
    layout: &StoreLayout,
    record: &CommitRecord,
) -> Result<(), SkillStoreError> {
    let (already_committed, existing) = with_current_index(layout, |index| {
        (
            index.transactions.contains_key(&record.transaction_id),
            index
                .operation(&record.operation_id)
                .map(|entry| entry.transaction_id.clone()),
        )
    })?;
    if already_committed {
        return Ok(());
    }
    if let Some(existing) = existing {
        return Err(SkillStoreError::JournalCorrupt(format!(
            "operation '{}' was already committed by transaction '{}'",
            record.operation_id, existing
        )));
    }
    let checked = checked_record(record)?;
    let mut bytes = serde_json::to_vec(&checked)
        .map_err(|error| SkillStoreError::serialization("serializing commit record", error))?;
    bytes.push(b'\n');
    append_and_sync(&layout.commits(), &bytes)
}

pub(crate) fn find_operation(
    layout: &StoreLayout,
    operation_id: &str,
    state: &super::metadata::StoreState,
) -> Result<Option<SkillCommitReceipt>, SkillStoreError> {
    // The caller has recovered outstanding journals under the store lock.
    // An in-progress publication writes state before appending the receipt,
    // so this check must never run from append_commit or inside recovery.
    with_current_index(layout, |index| {
        if state.generation > 0
            && let Some(last) = state.last_transaction_id.as_ref()
            && !index.transactions.get(last).is_some_and(|slot| {
                let entry = &index.records[*slot];
                entry.generation == state.generation
                    && entry.status == SkillStoreCommitStatus::Committed
            })
        {
            return Err(SkillStoreError::JournalCorrupt(
                "skill store state has no matching committed transaction".to_string(),
            ));
        }
        Ok(index.operation(operation_id).map(CommitRecord::receipt))
    })?
}

fn checked_record<T>(payload: &T) -> Result<CheckedRecord<T>, SkillStoreError>
where
    T: Serialize + Clone,
{
    let bytes = serde_json::to_vec(payload)
        .map_err(|error| SkillStoreError::serialization("serializing checked payload", error))?;
    Ok(CheckedRecord {
        length: bytes.len(),
        checksum: sha256(&bytes),
        payload: payload.clone(),
    })
}

fn verify_checked<T: Serialize>(checked: &CheckedRecord<T>) -> Result<(), SkillStoreError> {
    let bytes = serde_json::to_vec(&checked.payload)
        .map_err(|error| SkillStoreError::serialization("verifying checked payload", error))?;
    if bytes.len() != checked.length || sha256(&bytes) != checked.checksum {
        return Err(SkillStoreError::JournalCorrupt(
            "record length or checksum mismatch".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn sha256(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn validate_journal(journal: &TransactionJournal) -> Result<(), SkillStoreError> {
    if journal.schema != JOURNAL_SCHEMA
        || !journal.transaction_id.starts_with("skill-txn-")
        || journal.transaction_id.len() > 128
        || !journal
            .transaction_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        || journal.operation_id.is_empty()
        || journal.operation_id.len() > 256
        || journal.operation_id.chars().any(char::is_control)
        || journal.generation_after < journal.generation_before
        || journal.generation_after > journal.generation_before.saturating_add(1)
    {
        return Err(SkillStoreError::JournalCorrupt(
            "journal schema or transaction id is invalid".to_string(),
        ));
    }
    let transaction_prefix = PathBuf::from(".transactions").join(&journal.transaction_id);
    for item in &journal.moves {
        validate_live_content_path(&item.live)?;
        for path in item.staged.iter().chain(item.before_image.iter()) {
            let path = super::layout::validate_internal_relative_path(path)?;
            if !path.starts_with(&transaction_prefix) {
                return Err(SkillStoreError::JournalCorrupt(format!(
                    "transaction path '{}' is outside '{}'",
                    path.display(),
                    transaction_prefix.display()
                )));
            }
        }
    }
    for item in &journal.metadata_files {
        validate_live_metadata_path(&item.live)?;
        for path in std::iter::once(&item.staged).chain(item.before_image.iter()) {
            let path = super::layout::validate_internal_relative_path(path)?;
            if !path.starts_with(&transaction_prefix) {
                return Err(SkillStoreError::JournalCorrupt(format!(
                    "metadata transaction path '{}' is outside '{}'",
                    path.display(),
                    transaction_prefix.display()
                )));
            }
        }
    }
    Ok(())
}

fn validate_live_content_path(path: &Path) -> Result<(), SkillStoreError> {
    let canonical = super::layout::canonical_relative_path(path)?;
    let parts = canonical.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        [name] => super::layout::validate_skill_name(name),
        [".archive", name] => super::layout::validate_skill_name(name),
        _ => Err(SkillStoreError::JournalCorrupt(format!(
            "invalid live content path '{canonical}'"
        ))),
    }
}

fn validate_live_metadata_path(path: &Path) -> Result<(), SkillStoreError> {
    let canonical = super::layout::canonical_relative_path(path)?;
    if matches!(
        canonical.as_str(),
        super::layout::STATE_FILE
            | super::layout::PROVENANCE_FILE
            | super::layout::USAGE_FILE
            | super::layout::BUNDLED_MANIFEST_FILE
            | super::layout::BUILTIN_MANIFEST_FILE
            | super::layout::CURATOR_LOG_FILE
    ) {
        return Ok(());
    }
    let mut parts = canonical.split('/');
    let skill = parts.next().unwrap_or_default();
    super::layout::validate_skill_name(skill)?;
    let rest = parts.collect::<Vec<_>>().join("/");
    if rest.is_empty() || !rest.ends_with(".new") {
        return Err(SkillStoreError::JournalCorrupt(format!(
            "invalid live metadata path '{canonical}'"
        )));
    }
    Ok(())
}

fn bounded_actor(actor: &SkillMutationActor) -> SkillMutationActor {
    fn bounded(value: &str) -> String {
        value.chars().take(160).collect()
    }
    match actor {
        SkillMutationActor::ForegroundAgent {
            session_id,
            tool_call_id,
        } => SkillMutationActor::ForegroundAgent {
            session_id: bounded(session_id),
            tool_call_id: bounded(tool_call_id),
        },
        SkillMutationActor::BackgroundReview {
            session_id,
            job_id,
            agent_id,
            tool_call_id,
        } => SkillMutationActor::BackgroundReview {
            session_id: bounded(session_id),
            job_id: bounded(job_id),
            agent_id: bounded(agent_id),
            tool_call_id: bounded(tool_call_id),
        },
        SkillMutationActor::AutoCurator { session_id, job_id } => SkillMutationActor::AutoCurator {
            session_id: bounded(session_id),
            job_id: bounded(job_id),
        },
        SkillMutationActor::SkillHub {
            session_id,
            source_kind,
        } => SkillMutationActor::SkillHub {
            session_id: bounded(session_id),
            source_kind: bounded(source_kind),
        },
        SkillMutationActor::SpecInit {
            session_id,
            force_update,
        } => SkillMutationActor::SpecInit {
            session_id: session_id.as_deref().map(bounded),
            force_update: *force_update,
        },
        SkillMutationActor::BuiltinInstaller { build_id } => SkillMutationActor::BuiltinInstaller {
            build_id: bounded(build_id),
        },
        SkillMutationActor::System {
            component,
            session_id,
        } => SkillMutationActor::System {
            component: bounded(component),
            session_id: session_id.as_deref().map(bounded),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn commit(id: &str) -> CommitRecord {
        CommitRecord {
            schema: COMMIT_SCHEMA.into(),
            transaction_id: format!("skill-txn-{id}"),
            operation_id: id.into(),
            generation: 1,
            operation: SkillOperationKind::Install,
            actor: SkillMutationActor::System {
                component: "migration".into(),
                session_id: None,
            },
            before: Vec::new(),
            after: Vec::new(),
            changed_paths: Vec::new(),
            committed_at: Utc::now(),
            status: SkillStoreCommitStatus::Committed,
            journal_schema: JOURNAL_SCHEMA.into(),
        }
    }

    fn encoded(record: &CommitRecord) -> Vec<u8> {
        let mut bytes = serde_json::to_vec(&checked_record(record).unwrap()).unwrap();
        bytes.push(b'\n');
        bytes
    }

    #[test]
    fn only_exact_complete_log_prefixes_skip_decoding() {
        let temp = tempfile::tempdir().unwrap();
        let layout = StoreLayout::new(temp.path()).unwrap();
        let first = commit("first");
        let original = encoded(&first);
        std::fs::write(layout.commits(), &original).unwrap();
        let index = read_index(&layout, false, None).unwrap();
        DECODED_RECORDS.set(0);
        let same = read_index(&layout, false, Some(index)).unwrap();
        assert_eq!(DECODED_RECORDS.get(), 0);
        append_and_sync(&layout.commits(), &encoded(&commit("second"))).unwrap();
        let extended = read_index(&layout, false, Some(same)).unwrap();
        assert_eq!(DECODED_RECORDS.replace(0), 1);
        assert_eq!(extended.records.len(), 2);
        std::fs::write(layout.commits(), &original).unwrap();
        let shorter = read_index(&layout, false, Some(extended)).unwrap();
        assert_eq!(DECODED_RECORDS.replace(0), 1);
        assert!(shorter.operation("second").is_none());
        let mut other = first.clone();
        other.operation_id = "third".into();
        let replacement = encoded(&other);
        assert_eq!(replacement.len(), original.len());
        std::fs::write(layout.commits(), &replacement).unwrap();
        let changed = read_index(&layout, false, Some(shorter)).unwrap();
        assert_eq!(DECODED_RECORDS.replace(0), 1);
        assert!(changed.operation("first").is_none());
        assert_eq!(changed.operation("third"), Some(&other));
        std::fs::write(layout.commits(), &original[..original.len() - 1]).unwrap();
        let no_newline = read_index(&layout, false, Some(changed)).unwrap();
        append_and_sync(&layout.commits(), &replacement).unwrap();
        assert!(read_index(&layout, false, Some(no_newline)).is_err());
    }

    #[test]
    fn warmed_receipts_reject_corruption_unknown_schemas_and_duplicate_ids() {
        let temp = tempfile::tempdir().unwrap();
        let layout = StoreLayout::new(temp.path()).unwrap();
        let first = commit("first");
        let original = encoded(&first);
        for change in [
            "duplicate-transaction",
            "duplicate-operation",
            "new-schema",
            "invalid-tail",
            "changed-prefix",
        ] {
            std::fs::write(layout.commits(), &original).unwrap();
            let warm = read_index(&layout, false, None).unwrap();
            let mut next = commit("second");
            match change {
                "duplicate-transaction" => next.transaction_id.clone_from(&first.transaction_id),
                "duplicate-operation" => next.operation_id.clone_from(&first.operation_id),
                "new-schema" => next.schema = "kcoder.skill-commit/2".into(),
                "invalid-tail" => append_and_sync(&layout.commits(), b"{broken").unwrap(),
                _ => {
                    let mut bad = original.clone();
                    let offset = bad.windows(5).position(|v| v == b"first").unwrap();
                    bad[offset] = b'x';
                    std::fs::write(layout.commits(), bad).unwrap();
                }
            }
            if !matches!(change, "invalid-tail" | "changed-prefix") {
                append_and_sync(&layout.commits(), &encoded(&next)).unwrap();
            }
            let bytes = std::fs::read(layout.commits()).unwrap();
            assert!(
                matches!(
                    read_index(&layout, false, Some(warm)),
                    Err(SkillStoreError::JournalCorrupt(_))
                ),
                "{change}"
            );
            assert!(find_operation(&layout, "first", &Default::default()).is_err());
            assert_eq!(std::fs::read(layout.commits()).unwrap(), bytes);
        }
    }

    #[test]
    fn receipt_never_survives_log_disappearance_or_crosses_store_roots() {
        let left = tempfile::tempdir().unwrap();
        let right = tempfile::tempdir().unwrap();
        let a = StoreLayout::new(&left.path().join("skills")).unwrap();
        let b = StoreLayout::new(&right.path().join("skills")).unwrap();
        std::fs::create_dir(&a.root).unwrap();
        std::fs::create_dir(&b.root).unwrap();
        let first = commit("same");
        let mut second = first.clone();
        second.transaction_id = "skill-txn-else".into();
        std::fs::write(a.commits(), encoded(&first)).unwrap();
        std::fs::write(b.commits(), encoded(&second)).unwrap();
        std::thread::scope(|scope| {
            for (root, expected) in [(&a, &first), (&b, &second)] {
                scope.spawn(move || {
                    for _ in 0..12 {
                        let reopened = crate::SkillStore::open(&root.root).unwrap();
                        assert_eq!(reopened.receipt("same").unwrap(), Some(expected.receipt()));
                    }
                });
            }
        });
        let reopened = crate::SkillStore::open(&a.root).unwrap();
        assert_eq!(reopened.receipt("same").unwrap(), Some(first.receipt()));
        std::fs::remove_file(a.commits()).unwrap();
        assert_eq!(reopened.receipt("same").unwrap(), None);
        std::fs::write(a.commits(), encoded(&second)).unwrap();
        assert_eq!(reopened.receipt("same").unwrap(), Some(second.receipt()));
    }

    #[cfg(unix)]
    #[test]
    fn commit_log_rejects_leaf_symlink_and_hardlink_without_read_or_truncate() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("skills");
        std::fs::create_dir(&root).unwrap();
        let layout = StoreLayout::new(&root).unwrap();
        let outside = temp.path().join("outside");
        std::fs::write(&outside, b"\ninvalid-tail").unwrap();
        for hardlink in [false, true] {
            if hardlink {
                std::fs::hard_link(&outside, layout.commits()).unwrap();
            } else {
                std::os::unix::fs::symlink(&outside, layout.commits()).unwrap();
            }
            assert!(
                read_commits(&layout, true).is_err(),
                "aliased commit log was read"
            );
            assert_eq!(std::fs::read(&outside).unwrap(), b"\ninvalid-tail");
            std::fs::remove_file(layout.commits()).unwrap();
        }
    }

    #[test]
    fn journal_phase_is_monotonic() {
        assert!(TransactionPhase::Prepared.may_transition_to(TransactionPhase::Publishing));
        assert!(TransactionPhase::Prepared.may_transition_to(TransactionPhase::Aborted));
        assert!(!TransactionPhase::Prepared.may_transition_to(TransactionPhase::Committed));
        assert!(!TransactionPhase::Committed.may_transition_to(TransactionPhase::Publishing));
    }

    #[test]
    fn checked_record_detects_tampering() {
        let payload = vec!["one".to_string()];
        let mut checked = checked_record(&payload).unwrap();
        checked.payload.push("two".to_string());
        assert!(verify_checked(&checked).is_err());
    }

    #[test]
    fn journal_live_paths_cannot_target_internal_or_nested_locations() {
        assert!(validate_live_content_path(Path::new("demo")).is_ok());
        assert!(validate_live_content_path(Path::new(".archive/demo")).is_ok());
        assert!(validate_live_content_path(Path::new(".transactions/other")).is_err());
        assert!(validate_live_content_path(Path::new("demo/references")).is_err());
        assert!(validate_live_metadata_path(Path::new(".provenance.json")).is_ok());
        assert!(validate_live_metadata_path(Path::new("demo/SKILL.md.new")).is_ok());
        assert!(validate_live_metadata_path(Path::new("demo/SKILL.md")).is_err());
    }
}
