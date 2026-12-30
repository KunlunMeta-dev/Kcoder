//! Same-descriptor file snapshots and metadata identity lookups.
use super::super::control::{Counter, Final, Poll, ReadCheckpoint, Running};
use super::super::error::{PathRejection, WorkspaceReadError};
use super::super::{
    ReadControl, ReadLimits, WorkspaceEntryIdentity, WorkspaceEntryKind, WorkspaceFileSnapshot,
    WorkspaceRelativePath,
};
use super::{Chain, Identity, Inner, entry_identity_of, map_failure, map_io};
use kcoder_config::NativeEntryFacts;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

const BLOCK_BYTES: usize = 64 * 1024;

impl Inner {
    /// Start-of-operation checks shared by every operation: lexical deny, root binding
    /// and the current deny identities.
    pub(super) fn begin(
        &self,
        path: &WorkspaceRelativePath,
        run: &mut Running<'_, '_>,
    ) -> Result<HashSet<Identity>, WorkspaceReadError> {
        if self.lexically_denied(path.parts()) {
            return Err(WorkspaceReadError::Denied);
        }
        self.verify_root()?;
        let denied = self.denied_identities()?;
        run.checkpoint(ReadCheckpoint::Started)?;
        Ok(denied)
    }

    /// Final binding checks, run after the last checkpoint: the root pathname still
    /// names the held root, the current deny identities exclude everything in
    /// `published`, and `parts` re-resolves from the held root to `expected`.
    pub(super) fn verify_bindings(
        &self,
        parts: &[OsString],
        expected: &[Identity],
        published: &[Identity],
        control: &Final,
    ) -> Result<(Chain, HashSet<Identity>), WorkspaceReadError> {
        control.poll()?;
        self.verify_root()?;
        let denied = self.denied_identities()?;
        if published.iter().any(|identity| denied.contains(identity)) {
            return Err(WorkspaceReadError::Denied);
        }
        control.poll()?;
        let chain = self.verify_chain(parts, expected, &denied)?;
        control.poll()?;
        Ok((chain, denied))
    }

    /// Last check before publication, after every final re-probe: deny rules are
    /// resolved again (unsafe or exhausted rules fail closed), nothing in `published`
    /// is denied now, and the root pathname still names the held root. No earlier deny
    /// resolution is reused as an allow decision across the final pass.
    pub(super) fn reconcile_before_publish(
        &self,
        published: &[Identity],
        control: &Final,
    ) -> Result<(), WorkspaceReadError> {
        control.poll()?;
        let denied = self.denied_identities()?;
        if published.iter().any(|identity| denied.contains(identity)) {
            return Err(WorkspaceReadError::Denied);
        }
        control.poll()?;
        self.verify_root()?;
        control.poll()
    }

    pub(in super::super) fn read_file(
        &self,
        path: &WorkspaceRelativePath,
        limits: ReadLimits,
        control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceFileSnapshot, WorkspaceReadError> {
        let (parents, name) = match path.parts().split_last() {
            Some((name, parents)) => (parents, name),
            None => {
                return Err(WorkspaceReadError::InvalidPath(
                    PathRejection::RootHasNoLeaf,
                ));
            }
        };
        let mut run = control.start()?;
        let denied = self.begin(path, &mut run)?;
        let chain = self.open_chain(parents, &denied, Some(&mut run))?;
        let directory = chain.last(self);
        #[cfg(target_os = "linux")]
        let mut name_watch = directory
            .watch_namespace()
            .map_err(|_| WorkspaceReadError::NamespaceUnverifiable)?;
        let probe = self.probe(directory, name)?;
        match probe.kind {
            WorkspaceEntryKind::File => {}
            WorkspaceEntryKind::Directory => return Err(WorkspaceReadError::NotAFile),
            WorkspaceEntryKind::Link => return Err(WorkspaceReadError::Link),
            WorkspaceEntryKind::MultiplyLinkedFile => {
                return Err(WorkspaceReadError::MultiplyLinked);
            }
            WorkspaceEntryKind::MountPoint => return Err(WorkspaceReadError::MountBoundary),
            WorkspaceEntryKind::Special | WorkspaceEntryKind::Unavailable => {
                return Err(WorkspaceReadError::SpecialFile);
            }
        }
        if denied.contains(&probe.identity) {
            return Err(WorkspaceReadError::Denied);
        }
        self.count(Counter::FileOpen, 1);
        // A type or link-count failure after a clean probe means the entry was swapped.
        let mut file = directory
            .open_single_link_regular_file(name)
            .map_err(|error| map_failure(&error, WorkspaceReadError::Changed))?;
        let leaf = probe.identity;
        drop(probe);
        let opened = file_identity(&file)?;
        if (opened.device, opened.inode) != leaf || opened.device != self.root_device() {
            return Err(WorkspaceReadError::Changed);
        }
        if opened.len > limits.max_bytes() {
            return Err(WorkspaceReadError::TooLarge);
        }
        let chain_identities = chain.identities.clone();
        run.checkpoint(ReadCheckpoint::LeafOpened)?;
        #[cfg(target_os = "linux")]
        self.check_name(&mut name_watch)?;
        run.poll()?;
        let bytes = self.read_bounded(&mut file, limits.max_bytes(), &mut run)?;
        if file_identity(&file)? != opened || bytes.len() as u64 != opened.len {
            return Err(WorkspaceReadError::Changed);
        }

        // Final verification: nothing below can notify an observer.
        let control = run.into_final()?;
        #[cfg(target_os = "linux")]
        self.check_name(&mut name_watch)?;
        // Stamps can stay equal within one clock tick or be restored, so the bytes
        // themselves are re-read through the same descriptor after the last checkpoint.
        // The snapshot is what was observed consistently up to here; later writes are
        // not excluded by any check.
        // The digest is computed over the same chunks during that recheck, with polls
        // between chunks, so hashing cannot outlast the deadline unobserved.
        let sha256 = self.recheck_bytes(&mut file, &bytes, &control)?;
        if file_identity(&file)? != opened {
            return Err(WorkspaceReadError::Changed);
        }
        let mut published = chain_identities.clone();
        published.push(leaf);
        let (current, _) =
            self.verify_bindings(parents, &chain_identities, &published, &control)?;
        let current_leaf = self
            .probe(current.last(self), name)
            .map_err(|_| WorkspaceReadError::Changed)?;
        if entry_identity_of(&current_leaf.facts, WorkspaceEntryKind::File) != opened
            || file_identity(&file)? != opened
        {
            return Err(WorkspaceReadError::Changed);
        }
        drop(current_leaf);
        drop(current);
        self.reconcile_before_publish(&published, &control)?;
        #[cfg(target_os = "linux")]
        self.check_name(&mut name_watch)?;
        let snapshot = WorkspaceFileSnapshot {
            path: path.clone(),
            bytes,
            sha256,
            identity: opened,
        };
        // Immediately before success: an elapsed or cancelled operation never succeeds.
        control.poll()?;
        Ok(snapshot)
    }

    fn read_bounded(
        &self,
        file: &mut File,
        maximum: u64,
        run: &mut Running<'_, '_>,
    ) -> Result<Vec<u8>, WorkspaceReadError> {
        let mut bytes = Vec::new();
        let mut block = vec![0; BLOCK_BYTES];
        loop {
            let read = bytes.len() as u64;
            // One byte past the limit proves growth without buffering more.
            let room = maximum
                .checked_add(1)
                .and_then(|limit| limit.checked_sub(read))
                .ok_or(WorkspaceReadError::TooLarge)?;
            let want = usize::try_from(room.min(BLOCK_BYTES as u64))
                .map_err(|_| WorkspaceReadError::TooLarge)?;
            let count = file
                .read(&mut block[..want])
                .map_err(|error| map_io(&error))?;
            self.count(Counter::BytesRead, count as u64);
            if count == 0 {
                return Ok(bytes);
            }
            let total = read
                .checked_add(count as u64)
                .ok_or(WorkspaceReadError::TooLarge)?;
            if total > maximum {
                return Err(WorkspaceReadError::TooLarge);
            }
            bytes.extend_from_slice(&block[..count]);
            run.checkpoint(ReadCheckpoint::Reading { bytes: total })?;
        }
    }

    /// Re-read through the same descriptor, compare, and return the SHA-256 of the
    /// matching bytes. Polls before every chunk and after the digest is finished.
    fn recheck_bytes(
        &self,
        file: &mut File,
        expected: &[u8],
        control: &impl Poll,
    ) -> Result<String, WorkspaceReadError> {
        file.seek(SeekFrom::Start(0))
            .map_err(|error| map_io(&error))?;
        let mut hasher = Sha256::new();
        let mut block = vec![0; BLOCK_BYTES];
        let mut verified = 0;
        while verified < expected.len() {
            control.poll()?;
            let want = (expected.len() - verified).min(block.len());
            let count = file
                .read(&mut block[..want])
                .map_err(|error| map_io(&error))?;
            self.count(Counter::BytesRead, count as u64);
            if count == 0 || expected[verified..verified + count] != block[..count] {
                return Err(WorkspaceReadError::Changed);
            }
            hasher.update(&block[..count]);
            verified += count;
        }
        control.poll()?;
        let tail = file.read(&mut block[..1]).map_err(|error| map_io(&error))?;
        self.count(Counter::BytesRead, tail as u64);
        if tail != 0 {
            return Err(WorkspaceReadError::Changed);
        }
        let digest = format!("{:x}", hasher.finalize());
        control.poll()?;
        Ok(digest)
    }

    pub(in super::super) fn entry_identity(
        &self,
        path: &WorkspaceRelativePath,
        control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceEntryIdentity, WorkspaceReadError> {
        let mut run = control.start()?;
        let denied = self.begin(path, &mut run)?;
        let Some((name, parents)) = path.parts().split_last() else {
            let identity = self.root_entry_identity()?;
            let control = run.into_final()?;
            self.verify_bindings(&[], &[], &[], &control)?;
            if self.root_entry_identity()? != identity {
                return Err(WorkspaceReadError::Changed);
            }
            self.reconcile_before_publish(&[], &control)?;
            return Ok(identity);
        };
        let chain = self.open_chain(parents, &denied, Some(&mut run))?;
        let probe = self.probe(chain.last(self), name)?;
        if denied.contains(&probe.identity) {
            return Err(WorkspaceReadError::Denied);
        }
        let identity = entry_identity_of(&probe.facts, probe.kind);
        let leaf = probe.identity;
        drop(probe);
        let chain_identities = chain.identities.clone();
        drop(chain);
        let control = run.into_final()?;
        let mut published = chain_identities.clone();
        published.push(leaf);
        let (current, _) =
            self.verify_bindings(parents, &chain_identities, &published, &control)?;
        let again = self
            .probe(current.last(self), name)
            .map_err(|_| WorkspaceReadError::Changed)?;
        if entry_identity_of(&again.facts, again.kind) != identity {
            return Err(WorkspaceReadError::Changed);
        }
        drop(again);
        drop(current);
        self.reconcile_before_publish(&published, &control)?;
        Ok(identity)
    }

    fn root_entry_identity(&self) -> Result<WorkspaceEntryIdentity, WorkspaceReadError> {
        let facts = self
            .root_directory()
            .native_facts()
            .map_err(|error| map_io(&error))?;
        Ok(entry_identity_of(&facts, WorkspaceEntryKind::Directory))
    }
}

#[cfg(target_os = "linux")]
impl Inner {
    fn check_name(
        &self,
        watch: &mut kcoder_config::DirectoryNamespaceWatch<'_>,
    ) -> Result<(), WorkspaceReadError> {
        match watch.unchanged() {
            Ok(true) => Ok(()),
            Ok(false) => {
                self.verify_root()?;
                Err(WorkspaceReadError::Changed)
            }
            Err(_) => Err(WorkspaceReadError::NamespaceUnverifiable),
        }
    }
}

/// Metadata of an open leaf; anything other than a single-link regular file means the
/// held object changed type or gained a link.
fn file_identity(file: &File) -> Result<WorkspaceEntryIdentity, WorkspaceReadError> {
    let facts = NativeEntryFacts::of_file(file).map_err(|error| map_io(&error))?;
    if !facts.is_file || facts.link_count > 1 {
        return Err(WorkspaceReadError::Changed);
    }
    Ok(entry_identity_of(&facts, WorkspaceEntryKind::File))
}
