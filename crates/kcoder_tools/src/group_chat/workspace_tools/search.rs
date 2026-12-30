//! Bounded inventory, eligibility and coverage accounting shared by strict glob and grep.
//!
//! The inventory is one verified capability scan below the search base. Nothing is
//! pre-hashed and nothing outside the scan is listed. Coverage records every reason a
//! result could be partial, so callers never report an exhaustive count or "no match"
//! when an eligible entry was not evaluated.
use super::Worker;
use crate::group_chat::workspace_read::{
    MAX_WORKSPACE_SCAN_DEPTH, MAX_WORKSPACE_SCAN_ENTRIES, ScanCompletion, ScanLimits, ScanOptions,
    ScanStop, WorkspaceEntryKind, WorkspaceReadError, WorkspaceRelativePath,
};
use std::time::{Duration, SystemTime};

/// One readable regular-file candidate.
pub(crate) struct Candidate {
    pub(crate) path: WorkspaceRelativePath,
    /// Exact path text relative to the workspace root.
    pub(crate) text: String,
    /// Length observed by the verified inventory.
    pub(crate) len: u64,
    /// Modification time verified by the inventory, for ordering only.
    pub(crate) modified: SystemTime,
}

/// Seconds/nanoseconds stamps as a `SystemTime`; unknown or pre-epoch stamps sort as
/// the epoch, like the ordinary search's unreadable metadata.
pub(crate) fn system_time(stamp: Option<(i64, i64)>) -> SystemTime {
    stamp
        .and_then(|(secs, nanos)| {
            let secs = u64::try_from(secs).ok()?;
            let nanos = u32::try_from(nanos)
                .ok()
                .filter(|nanos| *nanos < 1_000_000_000)?;
            SystemTime::UNIX_EPOCH.checked_add(Duration::new(secs, nanos))
        })
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

/// Why a strict search covered less than every eligible entry.
#[derive(Debug, Default)]
pub(crate) struct Coverage {
    pub(crate) scan_stop: Option<ScanStop>,
    /// Entries whose names are not UTF-8; they were not evaluated against filters.
    pub(crate) non_utf8: usize,
    /// Eligible entries that strict mode cannot read: hard-linked files, entries this
    /// account cannot inspect, mount points, and files refused or changed when read.
    pub(crate) unreadable: usize,
    /// A search budget stopped the scan of contents.
    pub(crate) budget: Option<&'static str>,
    /// The call deadline stopped the scan of contents after this many files.
    pub(crate) deadline_after: Option<usize>,
}

impl Coverage {
    pub(crate) fn is_complete(&self) -> bool {
        self.scan_stop.is_none()
            && self.non_utf8 == 0
            && self.unreadable == 0
            && self.budget.is_none()
            && self.deadline_after.is_none()
    }

    /// Content-free list of the reasons, for model-visible notices.
    pub(crate) fn describe(&self) -> String {
        let mut reasons = Vec::new();
        match self.scan_stop {
            Some(ScanStop::EntryBudget) => reasons.push(format!(
                "the inventory reached its {MAX_WORKSPACE_SCAN_ENTRIES}-entry budget"
            )),
            Some(ScanStop::DepthLimit) => reasons.push(format!(
                "directories deeper than {MAX_WORKSPACE_SCAN_DEPTH} levels were not listed"
            )),
            Some(ScanStop::PathLimit) => {
                reasons.push("some names exceeded the workspace path length limit".to_string())
            }
            None => {}
        }
        if self.non_utf8 > 0 {
            reasons.push(format!(
                "{} entries with non-UTF-8 names were not evaluated",
                self.non_utf8
            ));
        }
        if self.unreadable > 0 {
            reasons.push(format!(
                "{} eligible entries could not be read in strict mode (hard-linked, unavailable, on another filesystem, changed, denied or over a size limit)",
                self.unreadable
            ));
        }
        if let Some(budget) = self.budget {
            reasons.push(format!("the {budget} stopped the search"));
        }
        if let Some(files) = self.deadline_after {
            reasons.push(format!("the call deadline was reached after {files} files"));
        }
        reasons.join("; ")
    }
}

/// Directory names that strict searches skip, mirroring the ordinary exclusions.
pub(crate) struct Exclusions<'a> {
    pub(crate) always: &'a [&'a str],
    /// Skipped unless the base path itself already lies below one of these names.
    pub(crate) generated: &'a [&'a str],
}

impl Exclusions<'_> {
    fn skip_generated(&self, base: &WorkspaceRelativePath) -> bool {
        !base.components().any(|component| {
            component
                .to_str()
                .is_some_and(|name| self.generated.contains(&name))
        })
    }

    fn excludes(&self, directories: &[&str], skip_generated: bool) -> bool {
        directories.iter().any(|name| {
            self.always.contains(name) || (skip_generated && self.generated.contains(name))
        })
    }
}

pub(crate) struct Inventory {
    pub(crate) files: Vec<Candidate>,
    pub(crate) coverage: Coverage,
}

/// Verified inventory below `base`, filtered to eligible regular files. `eligible`
/// receives the exact path text relative to `base`.
pub(crate) fn inventory(
    worker: &Worker,
    base: &WorkspaceRelativePath,
    exclusions: &Exclusions<'_>,
    eligible: &dyn Fn(&str) -> bool,
) -> Result<Inventory, WorkspaceReadError> {
    let limits = ScanLimits::new(MAX_WORKSPACE_SCAN_ENTRIES, MAX_WORKSPACE_SCAN_DEPTH)?;
    let skip_generated = exclusions.skip_generated(base);
    // Excluded directories are pruned by the scan itself, so none of their names or
    // bytes is visited or counted against the entry budget.
    let mut options = ScanOptions::new().prune_directory_names(exclusions.always)?;
    if skip_generated {
        options = options.prune_directory_names(exclusions.generated)?;
    }
    let scan =
        worker
            .capability
            .scan_with_options(base, limits, &options, &mut worker.control()?)?;
    let base_len = base.components().len();
    let mut coverage = Coverage {
        scan_stop: match scan.completion() {
            ScanCompletion::Complete => None,
            ScanCompletion::Incomplete(stop) => Some(stop),
        },
        ..Coverage::default()
    };
    let mut files = Vec::new();
    for entry in scan.entries() {
        worker.poll()?;
        let names = entry
            .path
            .components()
            .skip(base_len)
            .map(|component| component.to_str())
            .collect::<Option<Vec<_>>>();
        let readable_kind = !matches!(
            entry.kind,
            WorkspaceEntryKind::Directory | WorkspaceEntryKind::Link | WorkspaceEntryKind::Special
        );
        let Some(names) = names else {
            if readable_kind {
                coverage.non_utf8 += 1;
            }
            continue;
        };
        let Some((_, directories)) = names.split_last() else {
            continue;
        };
        if exclusions.excludes(directories, skip_generated) || !readable_kind {
            continue;
        }
        if entry
            .path
            .to_path_buf()
            .ancestors()
            .take(names.len())
            .any(kcoder_file_search::is_runtime_entry)
        {
            continue;
        }
        let relative = names.join("/");
        if entry.kind == WorkspaceEntryKind::MountPoint {
            // Contents on another filesystem are never covered.
            coverage.unreadable += 1;
            continue;
        }
        if !eligible(&relative) {
            continue;
        }
        match (entry.kind, entry.len, super::exact_text(&entry.path)) {
            (WorkspaceEntryKind::File, Some(len), Some(text)) => files.push(Candidate {
                path: entry.path.clone(),
                text,
                len,
                modified: system_time(entry.modified),
            }),
            _ => coverage.unreadable += 1,
        }
    }
    Ok(Inventory { files, coverage })
}
