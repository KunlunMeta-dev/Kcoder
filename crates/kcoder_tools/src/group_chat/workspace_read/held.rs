//! Held-handle implementation shared by Linux and Windows; see the module docs.
//!
//! All traversal reuses read-only `kcoder_config::PrivateDirectory` primitives:
//! `open_existing` (no-follow root walk, creates nothing), `open_entry_handle` (no-follow
//! `O_PATH` probe that never opens contents), `PrivateEntryHandle::open_child_directory`
//! (identity-checked no-follow child open), `open_single_link_regular_file` (no-follow,
//! non-blocking, `nlink == 1`) and `visit_entry_names_bounded`. The held directories are
//! private fields; none of the writing methods of `PrivateDirectory` is called.
//!
//! Identities, link counts and stamps come from `NativeEntryFacts`, which reads them from
//! the held handle on both platforms. On Windows every reparse point is a link, the
//! identity is the volume serial number and 64-bit file index, and there is no namespace
//! watch: a transient hard link is still refused by the single-link check on the opened
//! handle, and a renamed denied object keeps its identity.
mod platform;
mod read;
mod scan;

use super::control::{Counter, Counters, ReadCheckpoint, Running};
use super::error::{DenyRejection, RootRejection, WorkspaceReadError};
use super::path::{
    ROOT_PREFIX_COMPONENTS, canonical_absolute_components, components_start_with,
    validate_component,
};
use super::{
    DeniedPathSummary, MAX_WORKSPACE_DENIED_PATHS, MAX_WORKSPACE_PATH_COMPONENTS,
    WorkspaceEntryIdentity, WorkspaceEntryKind, WorkspaceReadCounters,
};
use kcoder_config::{NativeEntryFacts, PrivateDirectory, PrivateEntryHandle};
pub(super) use platform::map_io;
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

pub(super) type Identity = (u64, u64);

const MAX_OBSERVED_DENY_TARGETS: usize = super::MAX_WORKSPACE_OBSERVED_DENY_TARGETS;

/// Deny targets observed after construction. `exhausted` is permanent: once a new
/// target would exceed the capacity, every later operation of every clone fails closed.
#[derive(Default)]
struct ObservedDeny {
    targets: HashSet<Identity>,
    exhausted: bool,
}

pub(super) struct Inner {
    root_path: PathBuf,
    root_components: Vec<OsString>,
    root: PrivateDirectory,
    root_identity: Identity,
    root_device: u64,
    /// In-scope denied rules as root-relative components.
    rules: Vec<Vec<OsString>>,
    /// Identities bound at construction (in-scope and out-of-scope targets).
    bound: HashSet<Identity>,
    /// Rule targets first observed by a later operation. This only ever adds denials;
    /// it is never consulted as an allow verdict.
    observed: Mutex<ObservedDeny>,
    summary: DeniedPathSummary,
    counters: Counters,
}

pub(super) fn identity_of(facts: &NativeEntryFacts) -> Identity {
    (facts.device, facts.file_id)
}

pub(super) fn entry_identity_of(
    facts: &NativeEntryFacts,
    kind: WorkspaceEntryKind,
) -> WorkspaceEntryIdentity {
    WorkspaceEntryIdentity {
        kind,
        device: facts.device,
        inode: facts.file_id,
        len: facts.len,
        link_count: facts.link_count,
        modified: facts.modified,
        changed: facts.changed,
    }
}

fn io_error(error: &anyhow::Error) -> Option<&std::io::Error> {
    error
        .chain()
        .find_map(|cause| cause.downcast_ref::<std::io::Error>())
}

/// Map a Config primitive failure without its message (which can contain names).
pub(super) fn map_failure(
    error: &anyhow::Error,
    fallback: WorkspaceReadError,
) -> WorkspaceReadError {
    io_error(error).map_or(fallback, map_io)
}

/// One no-follow probe of a child entry.
pub(super) struct Probe<'a> {
    pub(super) handle: PrivateEntryHandle<'a>,
    pub(super) kind: WorkspaceEntryKind,
    pub(super) identity: Identity,
    pub(super) facts: NativeEntryFacts,
}

/// Directories held from the root down to the last opened component.
pub(super) struct Chain {
    directories: Vec<PrivateDirectory>,
    pub(super) identities: Vec<Identity>,
}

impl Chain {
    pub(super) fn last<'a>(&'a self, inner: &'a Inner) -> &'a PrivateDirectory {
        self.directories.last().unwrap_or(&inner.root)
    }
}

enum Resolution {
    Missing,
    Bound(Identity),
    Unsafe,
    Unopenable,
}

impl Inner {
    pub(super) fn open(root: &Path, denied: &[PathBuf]) -> Result<Self, WorkspaceReadError> {
        if !cfg!(any(target_os = "linux", windows)) {
            return Err(WorkspaceReadError::UnsupportedPlatform);
        }
        if denied.len() > MAX_WORKSPACE_DENIED_PATHS {
            return Err(WorkspaceReadError::TooManyDeniedPaths);
        }
        let invalid = WorkspaceReadError::InvalidRoot;
        let root_components = canonical_absolute_components(root).ok_or(if root.is_absolute() {
            invalid(RootRejection::NotCanonical)
        } else {
            invalid(RootRejection::NotAbsolute)
        })?;
        // A root needs a component past the platform prefix (none on Unix, the volume on
        // Windows); written as a lookup so the Unix case is not an always-false comparison.
        if root_components.get(ROOT_PREFIX_COMPONENTS).is_none() {
            return Err(invalid(RootRejection::FilesystemRoot));
        }
        let directory = PrivateDirectory::open_existing(root)
            .map_err(|error| invalid(platform::root_rejection(io_error(&error))))?;
        let facts = directory
            .native_facts()
            .map_err(|error| invalid(RootRejection::Io(error.kind())))?;
        if !facts.is_directory {
            return Err(invalid(RootRejection::NotOrdinaryDirectory));
        }
        let mut inner = Self {
            root_path: root.to_path_buf(),
            root_components,
            root: directory,
            root_identity: identity_of(&facts),
            root_device: facts.device,
            rules: Vec::new(),
            bound: HashSet::new(),
            observed: Mutex::new(ObservedDeny::default()),
            summary: DeniedPathSummary::default(),
            counters: Counters::default(),
        };
        for (index, path) in denied.iter().enumerate() {
            inner.bind_denied(index, path)?;
        }
        Ok(inner)
    }

    fn bind_denied(&mut self, index: usize, path: &Path) -> Result<(), WorkspaceReadError> {
        let reject = |reason| WorkspaceReadError::InvalidDeniedPath { index, reason };
        let components = denied_components(path).map_err(reject)?;
        let in_scope = if path.is_absolute() {
            if components_start_with(&self.root_components, &components) {
                return Err(reject(DenyRejection::CoversWorkspaceRoot));
            }
            components_start_with(&components, &self.root_components)
                .then(|| components[self.root_components.len()..].to_vec())
        } else {
            Some(components)
        };
        match in_scope {
            Some(rule) => {
                if rule.is_empty() {
                    return Err(reject(DenyRejection::CoversWorkspaceRoot));
                }
                if rule.len() > MAX_WORKSPACE_PATH_COMPONENTS {
                    return Err(reject(DenyRejection::TooLong));
                }
                for component in &rule {
                    validate_component(component)
                        .map_err(|_| reject(DenyRejection::NotCanonical))?;
                }
                match self.resolve_rule(&rule) {
                    Resolution::Bound(identity) => {
                        self.bound.insert(identity);
                        self.summary.in_scope_bound += 1;
                    }
                    Resolution::Missing => self.summary.in_scope_missing += 1,
                    Resolution::Unsafe => return Err(reject(DenyRejection::UnsafeComponent)),
                    Resolution::Unopenable => return Err(reject(DenyRejection::Unopenable)),
                }
                self.rules.push(rule);
            }
            None => {
                // Outside the allow boundary already. Binding existing targets (with and
                // without following links) only adds denials for aliases inside it.
                let mut bound = false;
                for facts in [
                    NativeEntryFacts::of_path_no_follow(path),
                    NativeEntryFacts::of_path_followed(path),
                ]
                .into_iter()
                .flatten()
                {
                    self.bound.insert(identity_of(&facts));
                    bound = true;
                }
                if bound {
                    self.summary.out_of_scope_bound += 1;
                } else {
                    self.summary.out_of_scope_unresolved += 1;
                }
            }
        }
        if self.bound.contains(&self.root_identity) {
            return Err(reject(DenyRejection::CoversWorkspaceRoot));
        }
        Ok(())
    }

    pub(super) fn root_path(&self) -> &Path {
        &self.root_path
    }

    pub(super) fn root_components(&self) -> &[OsString] {
        &self.root_components
    }

    pub(super) fn denied_summary(&self) -> DeniedPathSummary {
        self.summary
    }

    pub(super) fn counters(&self) -> WorkspaceReadCounters {
        self.counters.snapshot()
    }

    pub(super) fn count(&self, counter: Counter, amount: u64) {
        self.counters.add(counter, amount);
    }

    pub(super) fn root_device(&self) -> u64 {
        self.root_device
    }

    pub(super) fn root_directory(&self) -> &PrivateDirectory {
        &self.root
    }

    /// Lexical deny match of a relative path or any of its ancestors.
    pub(super) fn lexically_denied(&self, parts: &[OsString]) -> bool {
        self.rules
            .iter()
            .any(|rule| components_start_with(parts, rule))
    }

    /// The root pathname must still name the held root, walked without following links.
    pub(super) fn verify_root(&self) -> Result<(), WorkspaceReadError> {
        self.count(Counter::RootRebind, 1);
        let current = PrivateDirectory::open_existing(&self.root_path)
            .map_err(|_| WorkspaceReadError::RootChanged)?;
        let facts = current
            .native_facts()
            .map_err(|_| WorkspaceReadError::RootChanged)?;
        if identity_of(&facts) != self.root_identity {
            return Err(WorkspaceReadError::RootChanged);
        }
        Ok(())
    }

    /// Identities that are denied for this operation: everything bound at construction,
    /// every rule target observed by an earlier operation, and the current target of
    /// every in-scope rule.
    pub(super) fn denied_identities(&self) -> Result<HashSet<Identity>, WorkspaceReadError> {
        let mut current = Vec::new();
        for rule in &self.rules {
            match self.resolve_rule(rule) {
                Resolution::Bound(identity) => current.push(identity),
                Resolution::Missing => {}
                Resolution::Unsafe | Resolution::Unopenable => {
                    return Err(WorkspaceReadError::DenyRuleUnverifiable);
                }
            }
        }
        // A poisoned lock stays poisoned, so that failure is as permanent as exhaustion.
        let mut observed = self
            .observed
            .lock()
            .map_err(|_| WorkspaceReadError::DenyRuleUnverifiable)?;
        if observed.exhausted {
            return Err(WorkspaceReadError::DenyRuleUnverifiable);
        }
        for identity in current {
            if self.bound.contains(&identity) || observed.targets.contains(&identity) {
                continue;
            }
            // Capacity is checked before inserting. Once full, the capability can no
            // longer remember every denied target, so it refuses every later operation
            // (all clones share this state) instead of forgetting a denial.
            if observed.targets.len() >= MAX_OBSERVED_DENY_TARGETS {
                observed.exhausted = true;
                return Err(WorkspaceReadError::DenyRuleUnverifiable);
            }
            observed.targets.insert(identity);
        }
        Ok(self.bound.union(&observed.targets).copied().collect())
    }

    /// Resolve one rule from the held root without following links.
    fn resolve_rule(&self, rule: &[OsString]) -> Resolution {
        let mut held: Option<PrivateDirectory> = None;
        for (index, name) in rule.iter().enumerate() {
            let parent = held.as_ref().unwrap_or(&self.root);
            let probe = match self.probe(parent, name) {
                Ok(probe) => probe,
                Err(WorkspaceReadError::NotFound | WorkspaceReadError::NotADirectory) => {
                    return Resolution::Missing;
                }
                Err(WorkspaceReadError::Link) => return Resolution::Unsafe,
                Err(_) => return Resolution::Unopenable,
            };
            match probe.kind {
                WorkspaceEntryKind::Link => return Resolution::Unsafe,
                _ if index + 1 == rule.len() => return Resolution::Bound(probe.identity),
                WorkspaceEntryKind::Directory | WorkspaceEntryKind::MountPoint
                    if probe.facts.is_directory => {}
                // A non-directory ancestor means the rule has no target right now.
                _ => return Resolution::Missing,
            }
            self.count(Counter::DirectoryOpen, 1);
            let opened = probe.handle.open_child_directory();
            drop(probe);
            match opened {
                Ok(directory) => held = Some(directory),
                Err(error) => {
                    return match map_failure(&error, WorkspaceReadError::Changed) {
                        WorkspaceReadError::NotFound => Resolution::Missing,
                        WorkspaceReadError::Link => Resolution::Unsafe,
                        _ => Resolution::Unopenable,
                    };
                }
            }
        }
        Resolution::Missing
    }

    /// Classify one child entry through a no-follow probe that never opens contents.
    pub(super) fn probe<'a>(
        &self,
        parent: &'a PrivateDirectory,
        name: &OsStr,
    ) -> Result<Probe<'a>, WorkspaceReadError> {
        self.count(Counter::EntryProbe, 1);
        // The only non-I/O failure for a validated name is an unsupported entry type.
        let handle = parent
            .open_entry_handle(name)
            .map_err(|error| map_failure(&error, WorkspaceReadError::SpecialFile))?;
        let facts = handle.native_facts().map_err(|error| map_io(&error))?;
        let kind = if facts.is_link {
            WorkspaceEntryKind::Link
        } else if facts.device != self.root_device {
            WorkspaceEntryKind::MountPoint
        } else if facts.is_directory {
            WorkspaceEntryKind::Directory
        } else if facts.is_file && facts.link_count > 1 {
            WorkspaceEntryKind::MultiplyLinkedFile
        } else if facts.is_file {
            WorkspaceEntryKind::File
        } else {
            WorkspaceEntryKind::Special
        };
        Ok(Probe {
            handle,
            kind,
            identity: identity_of(&facts),
            facts,
        })
    }

    /// Open each component as an ordinary same-filesystem directory through its held
    /// parent, refusing denied identities.
    pub(super) fn open_chain(
        &self,
        parts: &[OsString],
        denied: &HashSet<Identity>,
        mut run: Option<&mut Running<'_, '_>>,
    ) -> Result<Chain, WorkspaceReadError> {
        let mut chain = Chain {
            directories: Vec::with_capacity(parts.len()),
            identities: Vec::with_capacity(parts.len()),
        };
        for (depth, name) in parts.iter().enumerate() {
            let parent = chain.last(self);
            let probe = self.probe(parent, name)?;
            match probe.kind {
                WorkspaceEntryKind::Directory => {}
                WorkspaceEntryKind::Link => return Err(WorkspaceReadError::Link),
                WorkspaceEntryKind::MountPoint => return Err(WorkspaceReadError::MountBoundary),
                _ => return Err(WorkspaceReadError::NotADirectory),
            }
            if denied.contains(&probe.identity) {
                return Err(WorkspaceReadError::Denied);
            }
            self.count(Counter::DirectoryOpen, 1);
            let directory = probe
                .handle
                .open_child_directory()
                .map_err(|error| map_failure(&error, WorkspaceReadError::Changed))?;
            let facts = directory.native_facts().map_err(|error| map_io(&error))?;
            if identity_of(&facts) != probe.identity || facts.device != self.root_device {
                return Err(WorkspaceReadError::Changed);
            }
            drop(probe);
            chain.directories.push(directory);
            chain.identities.push(identity_of(&facts));
            if let Some(run) = run.as_deref_mut() {
                run.checkpoint(ReadCheckpoint::AncestorOpened { depth: depth + 1 })?;
            }
        }
        Ok(chain)
    }

    /// Re-resolve `parts` from the held root and require the same identities.
    pub(super) fn verify_chain(
        &self,
        parts: &[OsString],
        expected: &[Identity],
        denied: &HashSet<Identity>,
    ) -> Result<Chain, WorkspaceReadError> {
        let chain = self
            .open_chain(parts, denied, None)
            .map_err(|error| match error {
                WorkspaceReadError::Denied => WorkspaceReadError::Denied,
                _ => WorkspaceReadError::Changed,
            })?;
        if chain.identities != expected {
            return Err(WorkspaceReadError::Changed);
        }
        Ok(chain)
    }
}

/// Lexical form of one denied path; no filesystem access.
fn denied_components(path: &Path) -> Result<Vec<OsString>, DenyRejection> {
    if path.as_os_str().is_empty() {
        return Err(DenyRejection::Empty);
    }
    if path.is_absolute() {
        return canonical_absolute_components(path).ok_or(DenyRejection::NotCanonical);
    }
    let mut components = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => {
                if components.is_empty() && name.as_encoded_bytes().first() == Some(&b'~') {
                    return Err(DenyRejection::HomeExpansion);
                }
                components.push(name.to_os_string());
            }
            Component::CurDir => {}
            Component::Prefix(_) => return Err(DenyRejection::PlatformPrefix),
            Component::RootDir | Component::ParentDir => return Err(DenyRejection::NotCanonical),
        }
    }
    if components.is_empty() {
        return Err(DenyRejection::CoversWorkspaceRoot);
    }
    Ok(components)
}
