//! Bounded breadth-first inventory through held handles.
//!
//! The first pass lists each directory and probes each entry. After the last
//! checkpoint, final verification re-resolves every listed directory from the held
//! root, re-enumerates it with the same bound and requires the identical name set, and
//! re-probes every published entry for an identical identity and stamps. Any difference
//! is an error, so a returned inventory (complete or a labelled prefix) is one that was
//! observed twice without change. The second pass costs the same bounded work as the
//! first and polls cancellation and the deadline throughout.
use super::super::control::{Counter, Final, Poll, ReadCheckpoint};
use super::super::error::WorkspaceReadError;
use super::super::{
    ReadControl, ScanCompletion, ScanLimits, ScanOptions, ScanStop, WorkspaceEntry,
    WorkspaceEntryIdentity, WorkspaceEntryKind, WorkspaceRelativePath, WorkspaceScan,
};
use super::{Identity, Inner, entry_identity_of, map_failure};
use kcoder_config::PrivateDirectory;
use std::cell::Cell;
use std::collections::VecDeque;
use std::ffi::OsString;

// The fixtures create Unix symlinks and permissions.
#[cfg(all(test, target_os = "linux"))]
mod tests;

/// Per-directory enumeration ceiling of the Config primitive; scan budgets stay below it.
const CONFIG_DIRECTORY_LIMIT: usize = 65_536;

struct Pending {
    path: WorkspaceRelativePath,
    depth: usize,
    /// Identity observed by the parent's probe; `None` for the start directory.
    expected: Option<Identity>,
}

/// What the first pass recorded for one enumerated name.
enum Observation {
    /// Denied by name or identity; never probed again and never published.
    Omitted,
    /// Published with this identity and these stamps.
    Entry(WorkspaceEntryIdentity),
    /// Published as `Special` or `Unavailable` because the probe failed this way.
    Failed(WorkspaceReadError),
    /// Not published because its path would exceed the path bounds.
    OverLimit,
}

/// One directory as listed by the first pass.
struct Listed {
    path: WorkspaceRelativePath,
    chain: Vec<Identity>,
    bound: usize,
    truncated: bool,
    names: Vec<OsString>,
    observations: Vec<Observation>,
}

impl Inner {
    pub(in super::super) fn scan(
        &self,
        start: &WorkspaceRelativePath,
        limits: ScanLimits,
        options: &ScanOptions,
        control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceScan, WorkspaceReadError> {
        let mut run = control.start()?;
        let mut pruned = 0usize;
        let denied = self.begin(start, &mut run)?;
        let mut listed = Vec::new();
        let mut queue = VecDeque::from([Pending {
            path: start.clone(),
            depth: 1,
            expected: None,
        }]);
        let mut seen = 0usize;
        let mut stop = None;
        while let Some(pending) = queue.pop_front() {
            run.poll()?;
            let chain = self.open_chain(pending.path.parts(), &denied, Some(&mut run))?;
            if let Some(expected) = pending.expected
                && chain.identities.last() != Some(&expected)
            {
                return Err(WorkspaceReadError::Changed);
            }
            let directory = chain.last(self);
            let bound = limits.max_entries() - seen;
            let (names, truncated) = self.list(directory, bound, &run)?;
            let mut observations = Vec::with_capacity(names.len());
            for name in &names {
                run.poll()?;
                seen += 1;
                let Ok(path) = pending.path.checked_child(name) else {
                    stop.get_or_insert(ScanStop::PathLimit);
                    observations.push(Observation::OverLimit);
                    continue;
                };
                if self.lexically_denied(path.parts()) {
                    observations.push(Observation::Omitted);
                    continue;
                }
                let probe = match self.probe(directory, name) {
                    Ok(probe) => probe,
                    // Removed between enumeration and probe: the listing is stale.
                    Err(WorkspaceReadError::NotFound) => return Err(WorkspaceReadError::Changed),
                    Err(error) => {
                        observations.push(Observation::Failed(error));
                        continue;
                    }
                };
                if denied.contains(&probe.identity) {
                    observations.push(Observation::Omitted);
                    continue;
                }
                let identity = entry_identity_of(&probe.facts, probe.kind);
                if probe.kind == WorkspaceEntryKind::Directory {
                    if options.prunes(name) {
                        // Published below like any directory, never listed or descended.
                        pruned += 1;
                    } else if pending.depth < limits.max_depth() {
                        queue.push_back(Pending {
                            path,
                            depth: pending.depth + 1,
                            expected: Some(probe.identity),
                        });
                    } else {
                        stop.get_or_insert(ScanStop::DepthLimit);
                    }
                }
                observations.push(Observation::Entry(identity));
            }
            listed.push(Listed {
                path: pending.path,
                chain: chain.identities.clone(),
                bound,
                truncated,
                names,
                observations,
            });
            drop(chain);
            run.checkpoint(ReadCheckpoint::DirectoryListed { entries: seen })?;
            if truncated {
                stop = Some(ScanStop::EntryBudget);
                break;
            }
        }
        let start_chain = match listed.first() {
            Some(first) => first.chain.clone(),
            None => return Err(WorkspaceReadError::Changed),
        };

        // Final verification: nothing below can notify an observer.
        let control = run.into_final()?;
        let mut published = Vec::new();
        for directory in &listed {
            published.extend(directory.chain.iter().copied());
            for observation in &directory.observations {
                if let Observation::Entry(identity) = observation {
                    published.push((identity.device, identity.inode));
                }
            }
        }
        let (_, denied) =
            self.verify_bindings(start.parts(), &start_chain, &published, &control)?;
        let mut entries = Vec::new();
        for directory in &listed {
            self.verify_listed(directory, &denied, &control, &mut entries)?;
        }
        #[cfg(all(test, target_os = "linux"))]
        tests::after_final_pass();
        // The deny set used during the final pass is not trusted for publication: rules
        // are resolved again against every traversed and published identity, then the
        // root binding is rechecked.
        self.reconcile_before_publish(&published, &control)?;
        entries.sort_by(|left, right| left.path.cmp(&right.path));
        let denied_omitted = listed
            .iter()
            .flat_map(|directory| &directory.observations)
            .filter(|observation| matches!(observation, Observation::Omitted))
            .count();
        let scan = WorkspaceScan {
            entries,
            completion: stop.map_or(ScanCompletion::Complete, ScanCompletion::Incomplete),
            denied_omitted,
            pruned,
        };
        // Immediately before success, after sorting: never succeed once elapsed.
        control.poll()?;
        Ok(scan)
    }

    /// Re-resolve, re-enumerate and re-probe one listed directory; append its entries.
    fn verify_listed(
        &self,
        listed: &Listed,
        denied: &std::collections::HashSet<Identity>,
        control: &Final,
        entries: &mut Vec<WorkspaceEntry>,
    ) -> Result<(), WorkspaceReadError> {
        control.poll()?;
        let chain = self.verify_chain(listed.path.parts(), &listed.chain, denied)?;
        let directory = chain.last(self);
        let (names, truncated) = self.list(directory, listed.bound, control)?;
        if names != listed.names || truncated != listed.truncated {
            return Err(WorkspaceReadError::Changed);
        }
        for (name, observation) in listed.names.iter().zip(&listed.observations) {
            control.poll()?;
            let (kind, len, modified) = match observation {
                Observation::Omitted | Observation::OverLimit => continue,
                Observation::Entry(expected) => {
                    let probe = self
                        .probe(directory, name)
                        .map_err(|_| WorkspaceReadError::Changed)?;
                    if entry_identity_of(&probe.facts, probe.kind) != *expected {
                        return Err(WorkspaceReadError::Changed);
                    }
                    if denied.contains(&probe.identity) {
                        return Err(WorkspaceReadError::Denied);
                    }
                    let file = expected.kind == WorkspaceEntryKind::File;
                    (
                        expected.kind,
                        file.then_some(expected.len),
                        file.then_some(expected.modified),
                    )
                }
                Observation::Failed(expected) => {
                    match self.probe(directory, name) {
                        Err(error) if error == *expected => {}
                        _ => return Err(WorkspaceReadError::Changed),
                    }
                    let kind = if *expected == WorkspaceReadError::SpecialFile {
                        WorkspaceEntryKind::Special
                    } else {
                        WorkspaceEntryKind::Unavailable
                    };
                    (kind, None, None)
                }
            };
            entries.push(WorkspaceEntry {
                path: listed.path.checked_child(name)?,
                kind,
                len,
                modified,
            });
        }
        Ok(())
    }

    /// Names of one directory, sorted. Returns at most `bound` names and whether at
    /// least one more existed. Enumeration never opens or follows an entry.
    fn list(
        &self,
        directory: &PrivateDirectory,
        bound: usize,
        control: &impl Poll,
    ) -> Result<(Vec<OsString>, bool), WorkspaceReadError> {
        debug_assert!(bound < CONFIG_DIRECTORY_LIMIT);
        let mut names = Vec::new();
        let truncated = Cell::new(false);
        let interrupted = Cell::new(None);
        let result = directory.visit_entry_names_bounded(CONFIG_DIRECTORY_LIMIT, |name| {
            if let Err(error) = control.poll() {
                interrupted.set(Some(error));
                anyhow::bail!("interrupted");
            }
            if names.len() == bound {
                truncated.set(true);
                anyhow::bail!("budget");
            }
            names.push(name.to_os_string());
            Ok(())
        });
        self.count(Counter::NameListed, names.len() as u64);
        if let Some(error) = interrupted.get() {
            return Err(error);
        }
        if let Err(error) = result
            && !truncated.get()
        {
            return Err(map_failure(
                &error,
                WorkspaceReadError::Io(std::io::ErrorKind::Other),
            ));
        }
        names.sort();
        Ok((names, truncated.get()))
    }
}
