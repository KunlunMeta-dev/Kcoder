//! Owner classification for Studio local-model leaves below a cache root.
//!
//! Electron's local model manager owns these paths. Storage helpers only use the
//! classification to omit rebuildable or user-managed payloads from a raw root
//! copy and to keep old-copy cleanup away from a configured models directory.
//! The Node counterpart is `apps/kcoder-studio/src/storage-local-models.mjs`.

use super::{StorageTreeEntryKind, StorageTreeInventory};
use crate::PrivateDirectory;
use anyhow::{Context, Result, ensure};
use kcoder_types::{StorageLocationRecord, StorageMigrationPlan};
use serde::Deserialize;
use std::{
    collections::BTreeSet,
    ffi::OsStr,
    io::Read,
    path::{Path, PathBuf},
};

/// Directory below a cache root and below a Desktop root.
pub const LOCAL_MODELS_DIRECTORY: &str = "local-models";
/// Electron desktop settings below `<desktopRoot>/local-models`.
pub const LOCAL_MODELS_SETTINGS_FILE: &str = "settings.json";
/// A legacy layout keeps its cache root at this child of the Native data root.
pub const LEGACY_CACHE_DIRECTORY: &str = "tmp";
const SETTINGS_LIMIT: u64 = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalModelLeafClass {
    /// Pinned runtimes can be downloaded again by their owner.
    RebuildableCache,
    /// Owner download staging; incomplete archives are never authoritative.
    Staging,
    /// User-managed model files; storage operations never copy or remove them.
    UserManagedData,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalModelStorageLeaf {
    pub name: &'static str,
    pub owner: &'static str,
    pub class: LocalModelLeafClass,
}

impl LocalModelStorageLeaf {
    /// No local-model cache leaf is part of a raw storage-root copy.
    pub fn excluded_from_copy(&self) -> bool {
        true
    }

    /// Only owner-rebuildable content may be removed by its owner. Storage
    /// cleanup removes nothing it did not copy, and never user-managed models.
    pub fn owner_may_remove(&self) -> bool {
        self.class != LocalModelLeafClass::UserManagedData
    }
}

/// Exact leaves of `<cacheRoot>/local-models`. Unknown siblings remain ordinary data.
pub static LOCAL_MODEL_STORAGE_LEAVES: [LocalModelStorageLeaf; 3] = [
    LocalModelStorageLeaf {
        name: "runtimes",
        owner: "local-model-runtimes",
        class: LocalModelLeafClass::RebuildableCache,
    },
    LocalModelStorageLeaf {
        name: "downloads",
        owner: "local-model-runtimes",
        class: LocalModelLeafClass::Staging,
    },
    LocalModelStorageLeaf {
        name: "models",
        owner: "local-model-files",
        class: LocalModelLeafClass::UserManagedData,
    },
];

fn same_name(left: &OsStr, right: &str) -> bool {
    if cfg!(windows) {
        left.to_str()
            .is_some_and(|left| left.eq_ignore_ascii_case(right))
    } else {
        left == OsStr::new(right)
    }
}

/// Classify a path relative to a cache root: the exact leaf or any descendant.
pub fn classify_local_model_cache_path(relative: &Path) -> Option<&'static LocalModelStorageLeaf> {
    let mut components = relative.components().map(|component| match component {
        std::path::Component::Normal(name) => Some(name),
        _ => None,
    });
    let directory = components.next()??;
    let leaf = components.next()??;
    if !same_name(directory, LOCAL_MODELS_DIRECTORY) || components.any(|part| part.is_none()) {
        return None;
    }
    LOCAL_MODEL_STORAGE_LEAVES
        .iter()
        .find(|candidate| same_name(leaf, candidate.name))
}

/// The default models directory for one resolved cache root.
pub fn default_models_directory(cache_root: &Path) -> PathBuf {
    cache_root.join(LOCAL_MODELS_DIRECTORY).join("models")
}

fn missing(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    })
}

/// Open one existing ordinary directory child; links, files and absence are `None`.
fn ordinary_child(parent: &PrivateDirectory, name: &OsStr) -> Result<Option<PrivateDirectory>> {
    let entry = match parent.open_entry_handle(name) {
        Ok(entry) => entry,
        Err(error) if missing(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    let metadata = entry.metadata();
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Ok(None);
    }
    Ok(Some(entry.open_child_directory()?))
}

/// Exact copy exclusions for the local-model leaves of a cache root nested at
/// `cache_relative` inside a held copy source (the legacy `tmp` cache).
///
/// Only existing ordinary directories are excluded. Links, files and unknown
/// names stay ordinary entries and keep every check of the copier.
pub fn local_model_copy_exclusions(
    source_root: &PrivateDirectory,
    cache_relative: &Path,
) -> Result<BTreeSet<PathBuf>> {
    let mut directory = source_root.try_clone()?;
    for component in cache_relative.components() {
        let std::path::Component::Normal(name) = component else {
            anyhow::bail!("STORAGE_LOCAL_MODEL_EXCLUSION_INVALID");
        };
        match ordinary_child(&directory, name)? {
            Some(child) => directory = child,
            None => return Ok(BTreeSet::new()),
        }
    }
    let Some(local_models) = ordinary_child(&directory, OsStr::new(LOCAL_MODELS_DIRECTORY))? else {
        return Ok(BTreeSet::new());
    };
    let mut exclusions = BTreeSet::new();
    for leaf in LOCAL_MODEL_STORAGE_LEAVES.iter() {
        if ordinary_child(&local_models, OsStr::new(leaf.name))?.is_some() {
            exclusions.insert(cache_relative.join(LOCAL_MODELS_DIRECTORY).join(leaf.name));
        }
    }
    Ok(exclusions)
}

/// Local-model exclusions for a copied Native persistent root. Its legacy
/// `tmp` child is the old (or current legacy) cache root.
pub fn persistent_root_local_model_exclusions(
    source: &Path,
    from_cache_root: &Path,
) -> Result<BTreeSet<PathBuf>> {
    let root = PrivateDirectory::open_existing(source)?;
    let mut caches = BTreeSet::from([PathBuf::from(LEGACY_CACHE_DIRECTORY)]);
    if let Ok(relative) = from_cache_root.strip_prefix(source)
        && !relative.as_os_str().is_empty()
    {
        caches.insert(relative.to_path_buf());
    }
    let mut exclusions = BTreeSet::new();
    for cache in caches {
        exclusions.extend(local_model_copy_exclusions(&root, &cache)?);
    }
    Ok(exclusions)
}

/// Check the copier's actual inventory: every observed local-model exclusion
/// is an excluded ordinary directory whose payload was never read.
pub fn validate_local_model_copy_exclusions(
    inventory: &StorageTreeInventory,
    exclusions: &BTreeSet<PathBuf>,
) -> Result<()> {
    for path in exclusions {
        let entry = inventory
            .entries
            .iter()
            .find(|entry| &entry.relative_path == path)
            .context("STORAGE_LOCAL_MODEL_EXCLUSION_CHANGED")?;
        ensure!(
            entry.excluded
                && entry.kind == StorageTreeEntryKind::Directory
                && entry.sha256.is_none(),
            "STORAGE_LOCAL_MODEL_EXCLUSION_CHANGED"
        );
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettings {
    version: u32,
    #[serde(default)]
    models_directory: Option<ModelsDirectory>,
}

#[derive(Deserialize)]
struct ModelsDirectory {
    path: PathBuf,
    #[allow(dead_code)]
    origin: ModelsDirectoryOrigin,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum ModelsDirectoryOrigin {
    Default,
    DefaultPinned,
    User,
}

/// Bounded read of the configured models directory. Absence is `None`; any
/// unreadable, oversized, invalid or future document is an error.
pub fn read_configured_models_directory(settings_file: &Path) -> Result<Option<PathBuf>> {
    let metadata = match std::fs::symlink_metadata(settings_file) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    ensure!(
        metadata.is_file() && metadata.len() <= SETTINGS_LIMIT,
        "STORAGE_LOCAL_MODEL_SETTINGS_INVALID"
    );
    let mut bytes = Vec::new();
    std::fs::File::open(settings_file)?
        .take(SETTINGS_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= SETTINGS_LIMIT,
        "STORAGE_LOCAL_MODEL_SETTINGS_INVALID"
    );
    let settings: DesktopSettings =
        serde_json::from_slice(&bytes).context("STORAGE_LOCAL_MODEL_SETTINGS_INVALID")?;
    ensure!(
        settings.version == 1,
        "STORAGE_LOCAL_MODEL_SETTINGS_VERSION_UNSUPPORTED"
    );
    let Some(directory) = settings.models_directory else {
        return Ok(None);
    };
    Ok(Some(super::resolve::absolute(&directory.path)?))
}

/// Models directories that old-copy cleanup must retain for one completed
/// operation: configured paths from every relevant Desktop settings file, plus
/// every default models directory of its original and current cache roots.
/// A settings file that exists but cannot be read fails closed.
pub(super) fn cleanup_protected_models_directories(
    selected: &StorageLocationRecord,
    plan: &StorageMigrationPlan,
) -> Result<BTreeSet<PathBuf>> {
    let desktop_roots = BTreeSet::from([
        selected.data_root.join("studio").join("desktop"),
        plan.target.data_root.join("studio").join("desktop"),
        plan.from.desktop_root.clone(),
    ]);
    let mut protected = BTreeSet::new();
    for root in desktop_roots {
        let file = root
            .join(LOCAL_MODELS_DIRECTORY)
            .join(LOCAL_MODELS_SETTINGS_FILE);
        let configured = read_configured_models_directory(&file)
            .context("STORAGE_SOURCE_CLEANUP_LOCAL_MODELS_UNCONFIRMED")?;
        protected.extend(configured);
    }
    let mut caches = vec![
        selected.cache_root.clone(),
        plan.target.cache_root.clone(),
        plan.from.cache_root.clone(),
        plan.from.data_root.join(LEGACY_CACHE_DIRECTORY),
    ];
    if let Some(original) = &plan.original {
        caches.push(original.cache_root.clone());
        caches.push(original.data_root.join(LEGACY_CACHE_DIRECTORY));
    }
    for cache in caches {
        protected.insert(default_models_directory(&cache));
    }
    Ok(protected)
}

#[cfg(test)]
#[path = "local_models_tests.rs"]
mod tests;
