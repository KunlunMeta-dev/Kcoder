//! Operation journal for remote writes: `<profile>/state/knowledge-hub/operations.jsonl`.
//!
//! Each line is the latest snapshot of one operation (`{"v":1,"operation":{...}}`); later
//! lines replace earlier ones with the same `operationId`. Entries are appended under
//! `operations.lock` before a write is sent and again when its state changes, never for
//! polling. When the file grows past its bound it is compacted by an atomic replace that
//! keeps the newest entries, preferring those whose outcome is still open.
//!
//! Entries hold identities, sizes, digests and server receipts. They never hold
//! credentials, document text, chunk content or full import URLs.
use crate::error::{SourceResult, invalid_request, source_error, storage_error};
use crate::store::{open_private_dir, read_bounded_file};
use kcoder_types::knowledge_hub::{KnowledgeHubErrorCode as Code, KnowledgeHubOperation};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::PathBuf;
use std::time::Duration;

const JOURNAL: &str = "operations.jsonl";
const LOCK: &str = "operations.lock";
const VERSION: u32 = 1;
const LOCK_WAIT: Duration = Duration::from_secs(5);
/// Hard read bound; a larger file is treated as damaged rather than loaded.
const MAX_JOURNAL_BYTES: u64 = 4 * 1024 * 1024;
/// Compact once the file passes this size.
const COMPACT_AT_BYTES: usize = 512 * 1024;
/// Operations kept by compaction across all connections.
pub(crate) const MAX_RETAINED_OPERATIONS: usize = 200;

#[derive(Serialize, Deserialize)]
struct Line {
    v: u32,
    operation: KnowledgeHubOperation,
}

/// What `begin` found for an operation ID.
#[derive(Debug)]
pub(crate) enum Begin {
    /// Journaled now; the caller may send it.
    Started,
    /// The ID already exists; the caller must not send blindly.
    Existing(Box<KnowledgeHubOperation>),
}

#[derive(Debug, Clone)]
pub(crate) struct OperationJournal {
    root: PathBuf,
}

struct Loaded {
    order: Vec<String>,
    operations: HashMap<String, KnowledgeHubOperation>,
    bytes: usize,
}

impl OperationJournal {
    /// `root` is `<profile>/state/knowledge-hub`.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn load(directory: &kcoder_config::PrivateDirectory) -> anyhow::Result<Loaded> {
        let bytes = read_bounded_file(directory, JOURNAL, MAX_JOURNAL_BYTES)?.unwrap_or_default();
        let mut loaded = Loaded {
            order: Vec::new(),
            operations: HashMap::new(),
            bytes: bytes.len(),
        };
        for line in bytes.split(|byte| *byte == b'\n') {
            if line.is_empty() {
                continue;
            }
            // A torn final append or an entry from a newer version is skipped, not fatal.
            let Ok(line) = serde_json::from_slice::<Line>(line) else {
                continue;
            };
            if line.v != VERSION {
                continue;
            }
            let id = line.operation.operation_id.clone();
            if loaded
                .operations
                .insert(id.clone(), line.operation)
                .is_none()
            {
                loaded.order.push(id);
            }
        }
        Ok(loaded)
    }

    fn with_lock<T>(
        &self,
        work: impl FnOnce(&kcoder_config::PrivateDirectory) -> SourceResult<T>,
    ) -> SourceResult<T> {
        let directory = open_private_dir(&self.root)
            .map_err(|error| storage_error("operation journal open", error))?;
        let _lock = directory
            .exclusive_lock_within(OsStr::new(LOCK), LOCK_WAIT)
            .map_err(|error| storage_error("operation journal lock", error))?
            .ok_or_else(|| {
                source_error(
                    Code::ServerError,
                    "the operation journal is busy; try again",
                )
                .with_reason("journalBusy")
            })?;
        work(&directory)
    }

    pub fn get(&self, operation_id: &str) -> SourceResult<Option<KnowledgeHubOperation>> {
        self.with_lock(|directory| {
            let mut loaded = Self::load(directory)
                .map_err(|error| storage_error("operation journal read", error))?;
            Ok(loaded.operations.remove(operation_id))
        })
    }

    /// Operations of one connection, newest first.
    pub fn list(&self, connection_id: &str) -> SourceResult<Vec<KnowledgeHubOperation>> {
        self.with_lock(|directory| {
            let loaded = Self::load(directory)
                .map_err(|error| storage_error("operation journal read", error))?;
            let mut items: Vec<_> = loaded
                .operations
                .into_values()
                .filter(|operation| operation.connection_id == connection_id)
                .collect();
            items.sort_by(|a, b| {
                b.created_at_ms
                    .cmp(&a.created_at_ms)
                    .then_with(|| b.operation_id.cmp(&a.operation_id))
            });
            Ok(items)
        })
    }

    /// Journal a new operation before it is sent. An existing ID is returned instead.
    pub fn begin(&self, operation: &KnowledgeHubOperation) -> SourceResult<Begin> {
        self.with_lock(|directory| {
            let loaded = Self::load(directory)
                .map_err(|error| storage_error("operation journal read", error))?;
            if let Some(existing) = loaded.operations.get(&operation.operation_id) {
                return Ok(Begin::Existing(Box::new(existing.clone())));
            }
            Self::append(directory, loaded, operation)?;
            Ok(Begin::Started)
        })
    }

    /// Record a new state of a journaled operation. Unchanged snapshots are not written.
    pub fn put(&self, operation: &KnowledgeHubOperation) -> SourceResult<()> {
        self.with_lock(|directory| {
            let loaded = Self::load(directory)
                .map_err(|error| storage_error("operation journal read", error))?;
            match loaded.operations.get(&operation.operation_id) {
                Some(existing) if existing == operation => Ok(()),
                Some(existing) if existing.connection_id != operation.connection_id => Err(
                    invalid_request("the operation belongs to another connection")
                        .with_reason("operationNotOwned"),
                ),
                _ => Self::append(directory, loaded, operation),
            }
        })
    }

    /// Forget every operation of a removed connection.
    pub fn remove_connection(&self, connection_id: &str) -> SourceResult<()> {
        self.with_lock(|directory| {
            let loaded = Self::load(directory)
                .map_err(|error| storage_error("operation journal read", error))?;
            if !loaded
                .operations
                .values()
                .any(|operation| operation.connection_id == connection_id)
            {
                return Ok(());
            }
            let kept: Vec<_> = loaded
                .order
                .iter()
                .filter_map(|id| loaded.operations.get(id))
                .filter(|operation| operation.connection_id != connection_id)
                .cloned()
                .collect();
            Self::rewrite(directory, kept)
        })
    }

    fn append(
        directory: &kcoder_config::PrivateDirectory,
        mut loaded: Loaded,
        operation: &KnowledgeHubOperation,
    ) -> SourceResult<()> {
        let mut line = serde_json::to_vec(&Line {
            v: VERSION,
            operation: operation.clone(),
        })
        .map_err(|error| storage_error("operation journal encode", error.into()))?;
        line.push(b'\n');
        if loaded.bytes + line.len() > COMPACT_AT_BYTES {
            let id = operation.operation_id.clone();
            if loaded
                .operations
                .insert(id.clone(), operation.clone())
                .is_none()
            {
                loaded.order.push(id);
            }
            let all = loaded
                .order
                .iter()
                .filter_map(|id| loaded.operations.get(id))
                .cloned()
                .collect();
            return Self::rewrite(directory, compact(all, &operation.operation_id));
        }
        directory
            .append(OsStr::new(JOURNAL), &line)
            .map_err(|error| storage_error("operation journal append", error))
    }

    fn rewrite(
        directory: &kcoder_config::PrivateDirectory,
        operations: Vec<KnowledgeHubOperation>,
    ) -> SourceResult<()> {
        let mut bytes = Vec::new();
        for operation in operations {
            serde_json::to_writer(
                &mut bytes,
                &Line {
                    v: VERSION,
                    operation,
                },
            )
            .map_err(|error| storage_error("operation journal encode", error.into()))?;
            bytes.push(b'\n');
        }
        directory
            .atomic_replace(OsStr::new(JOURNAL), &bytes)
            .map_err(|error| storage_error("operation journal write", error))
    }
}

/// Keep at most [`MAX_RETAINED_OPERATIONS`]: unresolved operations first (they still need a
/// decision), then the newest settled ones. `keep` (the one being written) always stays.
/// The result is in creation order.
pub(crate) fn compact(
    mut operations: Vec<KnowledgeHubOperation>,
    keep: &str,
) -> Vec<KnowledgeHubOperation> {
    operations.sort_by(|a, b| {
        let rank = |operation: &KnowledgeHubOperation| {
            (
                operation.operation_id != keep,
                !operation.state.unresolved(),
                std::cmp::Reverse(operation.updated_at_ms),
            )
        };
        rank(a).cmp(&rank(b))
    });
    operations.truncate(MAX_RETAINED_OPERATIONS);
    operations.sort_by_key(|operation| operation.created_at_ms);
    operations
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_types::knowledge_hub::{
        KnowledgeHubOperationKind, KnowledgeHubOperationState, KnowledgeHubOperationTarget,
    };

    fn operation(index: usize, state: KnowledgeHubOperationState) -> KnowledgeHubOperation {
        KnowledgeHubOperation {
            operation_id: format!("op-{index:08}"),
            connection_id: if index.is_multiple_of(2) {
                "khc-a"
            } else {
                "khc-b"
            }
            .into(),
            workspace_id: "ws-1".into(),
            kind: KnowledgeHubOperationKind::DocDelete,
            target: KnowledgeHubOperationTarget {
                doc_id: Some(format!("doc-{index}")),
                ..Default::default()
            },
            label: Some("x".repeat(180)),
            source: None,
            request_digest: None,
            prior_digest: None,
            state,
            outcome: None,
            receipt: None,
            error: None,
            attempts: 1,
            created_at_ms: index as i64,
            updated_at_ms: index as i64,
        }
    }

    #[test]
    fn begin_put_and_list_round_trip_and_skip_torn_lines() {
        let root = tempfile::tempdir().unwrap();
        let journal = OperationJournal::new(root.path());
        let first = operation(1, KnowledgeHubOperationState::Sending);
        assert!(matches!(journal.begin(&first).unwrap(), Begin::Started));
        assert!(matches!(journal.begin(&first).unwrap(), Begin::Existing(_)));
        let mut settled = first.clone();
        settled.state = KnowledgeHubOperationState::Accepted;
        journal.put(&settled).unwrap();
        // Unchanged snapshots are not appended again.
        let before = std::fs::metadata(root.path().join(JOURNAL)).unwrap().len();
        journal.put(&settled).unwrap();
        assert_eq!(
            std::fs::metadata(root.path().join(JOURNAL)).unwrap().len(),
            before
        );
        // A torn final append is ignored.
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(root.path().join(JOURNAL))
            .unwrap();
        std::io::Write::write_all(&mut file, b"{\"v\":1,\"operation\":{\"operat").unwrap();
        let listed = journal.list("khc-b").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].state, KnowledgeHubOperationState::Accepted);
        assert!(journal.list("khc-a").unwrap().is_empty());
        journal.remove_connection("khc-b").unwrap();
        assert!(journal.get("op-00000001").unwrap().is_none());
    }

    #[test]
    fn compaction_bounds_the_journal_and_keeps_open_outcomes() {
        let root = tempfile::tempdir().unwrap();
        let journal = OperationJournal::new(root.path());
        for index in 0..1500 {
            let state = if index < 5 {
                KnowledgeHubOperationState::Unknown
            } else {
                KnowledgeHubOperationState::Accepted
            };
            journal.put(&operation(index, state)).unwrap();
        }
        let size = std::fs::metadata(root.path().join(JOURNAL)).unwrap().len();
        assert!(size as usize <= COMPACT_AT_BYTES, "{size}");
        let all: Vec<_> = journal
            .list("khc-a")
            .unwrap()
            .into_iter()
            .chain(journal.list("khc-b").unwrap())
            .collect();
        assert!(all.len() <= MAX_RETAINED_OPERATIONS + 600);
        for index in 0..5 {
            assert!(
                journal.get(&format!("op-{index:08}")).unwrap().is_some(),
                "unresolved operation {index} was dropped"
            );
        }
        assert!(journal.get("op-00001499").unwrap().is_some());
    }
}
