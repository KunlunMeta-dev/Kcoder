//! Portable archive entry names and relative link targets.
//!
//! Every name is validated as `/`-separated UTF-8 independently of the host,
//! so a Linux build rejects the same Windows-hostile names as a Windows build.

use super::{ErrorCode, InstallError, InstallLimits};

const COMPONENT_LIMIT: usize = 255;
const DISPLAY_LIMIT: usize = 120;

/// One validated archive path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct EntryPath {
    pub(super) components: Vec<String>,
    /// The raw name ended with `/`.
    pub(super) directory_hint: bool,
}

fn unsafe_name(message: &str) -> InstallError {
    InstallError::new(ErrorCode::ArchiveUnsafe, message)
}

fn limit(message: &str) -> InstallError {
    InstallError::new(ErrorCode::ArchiveLimit, message)
}

/// Bounded, control-free entry name for diagnostics.
pub(super) fn display_name(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw)
        .chars()
        .map(|character| {
            if character.is_control() {
                '?'
            } else {
                character
            }
        })
        .take(DISPLAY_LIMIT)
        .collect()
}

fn is_device_name(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

/// Reject names that are empty, relative, reserved, or not portable to Windows.
pub(super) fn validate_component(part: &str) -> Result<(), InstallError> {
    if part.is_empty() {
        return Err(unsafe_name("empty path component"));
    }
    if part == "." || part == ".." {
        return Err(unsafe_name("relative path component"));
    }
    if part.len() > COMPONENT_LIMIT {
        return Err(limit("path component is too long"));
    }
    let reserved = |character: char| {
        character.is_control() || matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*')
    };
    if part.contains(['/', '\\']) || part.chars().any(reserved) {
        return Err(unsafe_name(
            "reserved character, drive, stream or separator",
        ));
    }
    if part.ends_with(['.', ' ']) {
        return Err(unsafe_name("trailing dot or space"));
    }
    if is_device_name(part) {
        return Err(unsafe_name("reserved device name"));
    }
    Ok(())
}

/// Parse a raw archive name. `./` and `.` alone are the archive root marker
/// (`None`); one leading `./` is accepted, any other `.` component is not.
pub(super) fn parse_entry_path(
    raw: &[u8],
    limits: &InstallLimits,
) -> Result<Option<EntryPath>, InstallError> {
    let text = std::str::from_utf8(raw).map_err(|_| unsafe_name("entry name is not UTF-8"))?;
    if text.len() > limits.max_path_bytes {
        return Err(limit("entry path is too long"));
    }
    if text == "." || text == "./" {
        return Ok(None);
    }
    if text.starts_with('/') {
        return Err(unsafe_name("absolute path"));
    }
    if text.contains('\\') {
        return Err(unsafe_name("backslash in path"));
    }
    let text = text.strip_prefix("./").unwrap_or(text);
    let directory_hint = text.ends_with('/');
    let body = text.strip_suffix('/').unwrap_or(text);
    let components = body.split('/').map(str::to_owned).collect::<Vec<_>>();
    if components.len() > limits.max_depth {
        return Err(limit("entry path is too deep"));
    }
    for component in &components {
        validate_component(component)?;
    }
    Ok(Some(EntryPath {
        components,
        directory_hint,
    }))
}

/// Validate a link's text lexically: it must be relative and resolve inside
/// the link's own top-level archive directory. Links through other links are
/// checked separately once every archive is extracted.
pub(super) fn validate_link_target(
    link: &[String],
    raw: &[u8],
    limits: &InstallLimits,
) -> Result<String, InstallError> {
    let text = std::str::from_utf8(raw).map_err(|_| unsafe_name("link target is not UTF-8"))?;
    if text.is_empty() {
        return Err(unsafe_name("empty link target"));
    }
    if text.len() > limits.max_link_bytes {
        return Err(limit("link target is too long"));
    }
    if text.starts_with('/') {
        return Err(unsafe_name("absolute link target"));
    }
    if text.contains(['\\', ':']) {
        return Err(unsafe_name("link target is not a portable relative path"));
    }
    if link.len() < 2 {
        return Err(unsafe_name("link outside a top-level archive directory"));
    }
    let mut resolved = link[..link.len() - 1]
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    for part in text.split('/') {
        match part {
            "." => {}
            ".." => {
                resolved.pop();
                if resolved.is_empty() {
                    return Err(unsafe_name("link target escapes its top-level directory"));
                }
            }
            name => {
                validate_component(name)?;
                resolved.push(name);
            }
        }
    }
    if resolved.len() < 2 || resolved[0] != link[0] {
        return Err(unsafe_name("link target escapes its top-level directory"));
    }
    Ok(text.to_owned())
}
