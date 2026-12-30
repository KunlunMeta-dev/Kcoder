//! Lexical workspace-relative paths. Parsing performs no filesystem access.
use super::error::{PathRejection, WorkspaceReadError};
use super::{MAX_WORKSPACE_PATH_BYTES, MAX_WORKSPACE_PATH_COMPONENTS};
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::path::{Component, Path, PathBuf};

/// Maximum bytes of one component, matching common filesystem name limits.
const MAX_COMPONENT_BYTES: usize = 255;

/// A validated path below the bound workspace root. The empty path names the root.
///
/// It holds only ordinary components: no root, prefix, `.`/`..` or `~` expansion.
/// Validity is lexical; every filesystem step is re-checked through held handles.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct WorkspaceRelativePath {
    components: Vec<OsString>,
}

impl WorkspaceRelativePath {
    /// The workspace root itself.
    pub fn root() -> Self {
        Self {
            components: Vec::new(),
        }
    }

    /// Parse a relative path. Leading `./` is accepted; `""` and `"."` name the root.
    pub fn parse(path: impl AsRef<Path>) -> Result<Self, WorkspaceReadError> {
        let path = path.as_ref();
        let invalid = |reason| WorkspaceReadError::InvalidPath(reason);
        if path.as_os_str().len() > MAX_WORKSPACE_PATH_BYTES {
            return Err(invalid(PathRejection::TooLong));
        }
        let mut components = Vec::new();
        for component in path.components() {
            match component {
                Component::Prefix(_) => return Err(invalid(PathRejection::PlatformPrefix)),
                Component::RootDir => return Err(invalid(PathRejection::Absolute)),
                Component::ParentDir => return Err(invalid(PathRejection::ParentTraversal)),
                Component::CurDir => {}
                Component::Normal(name) => {
                    if components.is_empty() && starts_with_tilde(name) {
                        return Err(invalid(PathRejection::HomeExpansion));
                    }
                    validate_component(name)?;
                    components.push(name.to_os_string());
                }
            }
        }
        check_bounds(&components)?;
        Ok(Self { components })
    }

    pub fn is_root(&self) -> bool {
        self.components.is_empty()
    }

    pub fn components(&self) -> impl ExactSizeIterator<Item = &OsStr> {
        self.components.iter().map(OsString::as_os_str)
    }

    pub fn file_name(&self) -> Option<&OsStr> {
        self.components.last().map(OsString::as_os_str)
    }

    /// The relative path, for display or later re-parsing. Never join it onto a root
    /// and reopen it with path APIs; that would discard the held-handle guarantees.
    pub fn to_path_buf(&self) -> PathBuf {
        self.components.iter().collect()
    }

    pub(super) fn parts(&self) -> &[OsString] {
        &self.components
    }

    /// Build from already-split components with the same component and total bounds
    /// as [`Self::parse`].
    pub(super) fn from_parts(components: Vec<OsString>) -> Result<Self, WorkspaceReadError> {
        for component in &components {
            validate_component(component)?;
        }
        check_bounds(&components)?;
        Ok(Self { components })
    }

    /// One more component, refused rather than produced when it would exceed a bound.
    pub(super) fn checked_child(&self, name: &OsStr) -> Result<Self, WorkspaceReadError> {
        validate_component(name)?;
        let mut components = Vec::with_capacity(self.components.len() + 1);
        components.extend(self.components.iter().cloned());
        components.push(name.to_os_string());
        check_bounds(&components)?;
        Ok(Self { components })
    }
}

/// Component count and `/`-joined byte length limits shared by every constructor.
fn check_bounds(components: &[OsString]) -> Result<(), WorkspaceReadError> {
    let too_long = WorkspaceReadError::InvalidPath(PathRejection::TooLong);
    if components.len() > MAX_WORKSPACE_PATH_COMPONENTS {
        return Err(too_long);
    }
    let separators = components.len().saturating_sub(1);
    let bytes = components
        .iter()
        .try_fold(separators, |total, component| {
            total.checked_add(component.len())
        })
        .ok_or(too_long)?;
    if bytes > MAX_WORKSPACE_PATH_BYTES {
        return Err(too_long);
    }
    Ok(())
}

fn starts_with_tilde(name: &OsStr) -> bool {
    name.as_encoded_bytes().first() == Some(&b'~')
}

pub(super) fn validate_component(name: &OsStr) -> Result<(), WorkspaceReadError> {
    let bytes = name.as_encoded_bytes();
    let invalid = WorkspaceReadError::InvalidPath(PathRejection::InvalidComponent);
    if bytes.is_empty() || bytes.contains(&0) || bytes == b"." || bytes == b".." {
        return Err(invalid);
    }
    if bytes.len() > MAX_COMPONENT_BYTES {
        return Err(WorkspaceReadError::InvalidPath(PathRejection::TooLong));
    }
    #[cfg(windows)]
    {
        // Alternate data streams, separators and trailing dot/space aliases.
        if bytes.iter().any(|byte| {
            matches!(
                byte,
                b':' | b'\\' | b'/' | b'<' | b'>' | b'"' | b'|' | b'?' | b'*'
            )
        }) || matches!(bytes.last(), Some(b'.' | b' '))
        {
            return Err(invalid);
        }
    }
    Ok(())
}

/// Leading components of an absolute path that name its filesystem root rather than a
/// directory: the drive (`C:`) on Windows, nothing on Unix.
pub(super) const ROOT_PREFIX_COMPONENTS: usize = if cfg!(windows) { 1 } else { 0 };

/// Whether `path` begins with `prefix`. Windows names compare without case, as the
/// filesystem resolves them; Unix names compare byte-exactly. Identity checks still back
/// every lexical match.
pub(super) fn components_start_with(path: &[OsString], prefix: &[OsString]) -> bool {
    path.len() >= prefix.len()
        && path
            .iter()
            .zip(prefix)
            .all(|(left, right)| same_component(left, right))
}

#[cfg(windows)]
fn same_component(left: &OsStr, right: &OsStr) -> bool {
    left == right || left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
}

#[cfg(not(windows))]
fn same_component(left: &OsStr, right: &OsStr) -> bool {
    left == right
}

/// Canonical absolute form check without filesystem access: only a root and ordinary
/// components, and the text must equal its rebuilt form (no `.`, `..` or `//`). On
/// Windows only a drive-letter path is accepted, and its drive is the first component, so
/// that paths on different drives never share a prefix.
pub(super) fn canonical_absolute_components(path: &Path) -> Option<Vec<OsString>> {
    if !path.is_absolute() {
        return None;
    }
    let mut components = Vec::new();
    let mut rebuilt = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir => rebuilt.push(component.as_os_str()),
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                // Verbatim, UNC and device paths name other namespaces; refuse them.
                let std::path::Prefix::Disk(_) = prefix.kind() else {
                    return None;
                };
                components.push(component.as_os_str().to_ascii_uppercase());
                rebuilt.push(component.as_os_str());
            }
            Component::Normal(name) => {
                components.push(name.to_os_string());
                rebuilt.push(name);
            }
            _ => return None,
        }
    }
    let text = path.as_os_str().as_encoded_bytes();
    let trimmed = if text.len() > 1 && text.ends_with(b"/") {
        &text[..text.len() - 1]
    } else {
        text
    };
    (trimmed == rebuilt.as_os_str().as_encoded_bytes()).then_some(components)
}

impl fmt::Display for WorkspaceRelativePath {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.components.is_empty() {
            return formatter.write_str(".");
        }
        for (index, component) in self.components.iter().enumerate() {
            if index > 0 {
                formatter.write_str("/")?;
            }
            write!(formatter, "{}", component.to_string_lossy())?;
        }
        Ok(())
    }
}

impl fmt::Debug for WorkspaceRelativePath {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "WorkspaceRelativePath({self})")
    }
}
