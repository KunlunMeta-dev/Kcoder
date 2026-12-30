//! Append-only receipt keys with bounded leaf reads. The owner keeps the existing
//! shared/exclusive lease through lookup or publication of the new root.
use anyhow::{Context, Result, ensure};
use kcoder_config::{PortableLeaseIdentity, PrivateDirectory};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, ffi::OsStr, io::Read};

#[cfg(test)]
mod tests;

const MAX_PAGE_BYTES: usize = 512 * 1024;
const INVALID: &str = "NATIVE_RECEIPT_INDEX_INVALID";

pub(super) trait Entry: Clone + Serialize + DeserializeOwned {
    const FILE_STEM: &str;
    const LEAF_SIZE: usize;

    fn validate_entry(&self, key: &str) -> Result<()>;
}

// An unpaged index stays byte-compatible with the existing JSON map. Page
// names are derived here, never taken from a saved file or a caller.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Index<V> {
    Flat(BTreeMap<String, V>),
    Paged(Branch),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Branch {
    version: u8,
    children: BTreeMap<String, Link>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Link {
    slot: bool,
    count: usize,
    digest: String,
}

pub(super) struct PageObservation {
    name: String,
    identity: PortableLeaseIdentity,
    bytes: Vec<u8>,
}

impl PageObservation {
    fn read(directory: &PrivateDirectory, name: String) -> Result<Self> {
        let file = directory
            .open_single_link_regular_file(OsStr::new(&name))
            .context("NATIVE_RECEIPT_INDEX_PAGE_REQUIRED")?;
        let identity = directory.portable_regular_handle_identity(&file)?;
        let mut bytes = Vec::new();
        file.take(MAX_PAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= MAX_PAGE_BYTES, INVALID);
        Ok(Self {
            name,
            identity,
            bytes,
        })
    }

    pub(super) fn current(&self, directory: &PrivateDirectory) -> Result<bool> {
        let current = Self::read(directory, self.name.clone())?;
        Ok(current.identity == self.identity && current.bytes == self.bytes)
    }

    pub(super) fn size(&self) -> usize {
        self.bytes.len()
    }
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn page_name<V: Entry>(prefix: &str, slot: bool) -> String {
    format!("{}-{prefix}-{}.json", V::FILE_STEM, u8::from(slot))
}

impl<V: Entry> Index<V> {
    pub(super) fn empty() -> Self {
        Self::Flat(BTreeMap::new())
    }

    pub(super) fn len(&self) -> usize {
        match self {
            Self::Flat(items) => items.len(),
            Self::Paged(branch) => branch.children.values().map(|c| c.count).sum(),
        }
    }

    pub(super) fn validate(&self) -> Result<()> {
        self.validate_at("")
    }

    // Only storage migration inspects all descendant pages. Runtime reads
    // validate the root and the selected path under the same owner lease.
    pub(super) fn validate_pages(&self, directory: &PrivateDirectory) -> Result<()> {
        self.visit_pages(directory, "")
    }

    fn visit_pages(&self, directory: &PrivateDirectory, prefix: &str) -> Result<()> {
        if let Self::Paged(branch) = self {
            for (digit, link) in &branch.children {
                let next = format!("{prefix}{digit}");
                Self::load(directory, &next, link)?
                    .0
                    .visit_pages(directory, &next)?;
            }
        }
        Ok(())
    }

    fn validate_at(&self, prefix: &str) -> Result<()> {
        match self {
            Self::Flat(items) => {
                ensure!(items.len() <= V::LEAF_SIZE, INVALID);
                for (key, value) in items {
                    value.validate_entry(key)?;
                    ensure!(
                        prefix.is_empty() || hash(key.as_bytes()).starts_with(prefix),
                        INVALID
                    );
                }
            }
            Self::Paged(branch) => {
                ensure!(
                    branch.version == 2 && prefix.len() < 64 && !branch.children.is_empty(),
                    INVALID
                );
                let mut count = 0usize;
                for (digit, link) in &branch.children {
                    ensure!(
                        digit.len() == 1
                            && digit.as_bytes()[0].is_ascii_hexdigit()
                            && !digit.as_bytes()[0].is_ascii_uppercase()
                            && link.count > 0
                            && link.digest.len() == 64
                            && link.digest.bytes().all(|b| b.is_ascii_hexdigit()),
                        INVALID
                    );
                    count = count.checked_add(link.count).context(INVALID)?;
                }
                ensure!(count > V::LEAF_SIZE, INVALID);
            }
        }
        Ok(())
    }

    fn load(
        directory: &PrivateDirectory,
        prefix: &str,
        link: &Link,
    ) -> Result<(Self, PageObservation)> {
        let seen = PageObservation::read(directory, page_name::<V>(prefix, link.slot))?;
        ensure!(hash(&seen.bytes) == link.digest, INVALID);
        let child: Self = serde_json::from_slice(&seen.bytes).context(INVALID)?;
        child.validate_at(prefix)?;
        ensure!(child.len() == link.count, INVALID);
        Ok((child, seen))
    }

    pub(super) fn get(&self, directory: &PrivateDirectory, key: &str) -> Result<Option<V>> {
        self.observe(directory, key, &mut Vec::new())
    }

    pub(super) fn observe(
        &self,
        directory: &PrivateDirectory,
        key: &str,
        pages: &mut Vec<PageObservation>,
    ) -> Result<Option<V>> {
        if let Self::Flat(items) = self {
            return Ok(items.get(key).cloned());
        }
        let route = hash(key.as_bytes());
        let mut current = self;
        let mut child;
        for step in 0..route.len() {
            let Self::Paged(branch) = current else { break };
            let Some(link) = branch.children.get(&route[step..step + 1]) else {
                return Ok(None);
            };
            let (page, seen) = Self::load(directory, &route[..=step], link)?;
            pages.push(seen);
            child = page;
            current = &child;
        }
        let Self::Flat(items) = current else {
            anyhow::bail!(INVALID)
        };
        Ok(items.get(key).cloned())
    }

    pub(super) fn insert(
        &mut self,
        directory: &PrivateDirectory,
        key: String,
        value: V,
    ) -> Result<()> {
        value.validate_entry(&key)?;
        self.add(directory, "", &hash(key.as_bytes()), key, value)
    }

    fn add(
        &mut self,
        directory: &PrivateDirectory,
        prefix: &str,
        route: &str,
        key: String,
        value: V,
    ) -> Result<()> {
        if let Self::Flat(items) = self {
            ensure!(!items.contains_key(&key), "NATIVE_RECEIPT_INDEX_DUPLICATE");
            items.insert(key, value);
            if items.len() > V::LEAF_SIZE {
                *self = Self::split(directory, prefix, std::mem::take(items))?;
            }
            return Ok(());
        }
        let Self::Paged(branch) = self else {
            unreachable!()
        };
        let depth = prefix.len();
        let digit = route.get(depth..depth + 1).context(INVALID)?;
        let next = &route[..=depth];
        let (mut page, slot) = match branch.children.get(digit) {
            Some(old) => (Self::load(directory, next, old)?.0, !old.slot),
            None => (Self::empty(), false),
        };
        page.add(directory, next, route, key, value)?;
        branch
            .children
            .insert(digit.to_owned(), page.publish(directory, next, slot)?);
        Ok(())
    }

    fn split(
        directory: &PrivateDirectory,
        prefix: &str,
        items: BTreeMap<String, V>,
    ) -> Result<Self> {
        let mut groups = BTreeMap::<String, BTreeMap<String, V>>::new();
        for (key, value) in items {
            let route = hash(key.as_bytes());
            let digit = route.get(prefix.len()..prefix.len() + 1).context(INVALID)?;
            groups
                .entry(digit.to_owned())
                .or_default()
                .insert(key, value);
        }
        let mut children = BTreeMap::new();
        for (digit, group) in groups {
            let next = format!("{prefix}{digit}");
            let child = if group.len() > V::LEAF_SIZE {
                Self::split(directory, &next, group)?
            } else {
                Self::Flat(group)
            };
            children.insert(digit, child.publish(directory, &next, false)?);
        }
        Ok(Self::Paged(Branch {
            version: 2,
            children,
        }))
    }

    // The inactive slot is replaceable. A crash before the owner's atomic
    // root replacement leaves every page of the old tree reachable.
    fn publish(&self, directory: &PrivateDirectory, prefix: &str, slot: bool) -> Result<Link> {
        let bytes = serde_json::to_vec(self)?;
        ensure!(bytes.len() <= MAX_PAGE_BYTES, INVALID);
        directory.atomic_replace(OsStr::new(&page_name::<V>(prefix, slot)), &bytes)?;
        Ok(Link {
            slot,
            count: self.len(),
            digest: hash(&bytes),
        })
    }

    pub(super) fn window(
        &self,
        directory: &PrivateDirectory,
        offset: usize,
        limit: usize,
    ) -> Result<Vec<(String, V)>> {
        let mut result = Vec::new();
        self.collect(directory, "", offset, limit, &mut result)?;
        Ok(result)
    }

    fn collect(
        &self,
        directory: &PrivateDirectory,
        prefix: &str,
        mut offset: usize,
        limit: usize,
        result: &mut Vec<(String, V)>,
    ) -> Result<()> {
        match self {
            Self::Flat(items) => {
                result.extend(
                    items
                        .iter()
                        .skip(offset)
                        .take(limit.saturating_sub(result.len()))
                        .map(|(key, value)| (key.clone(), value.clone())),
                );
            }
            Self::Paged(branch) => {
                for (digit, link) in &branch.children {
                    if result.len() >= limit {
                        break;
                    }
                    if offset >= link.count {
                        offset -= link.count;
                        continue;
                    }
                    let next = format!("{prefix}{digit}");
                    Self::load(directory, &next, link)?
                        .0
                        .collect(directory, &next, offset, limit, result)?;
                    offset = 0;
                }
            }
        }
        Ok(())
    }
}
