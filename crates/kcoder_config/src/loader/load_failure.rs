//! Boundary attribution only. Native diagnostic DTOs never contain raw causes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsLoadFailureKind {
    Parse,
    Schema,
    PrivateAccess,
    OverlayUnavailable,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettingsLoadFailure {
    pub kind: SettingsLoadFailureKind,
    pub overlay: Option<usize>,
    detail: Option<String>,
    pub location: Option<(&'static str, usize, usize)>,
}
impl SettingsLoadFailure {
    pub const fn new(kind: SettingsLoadFailureKind) -> Self {
        Self {
            kind,
            overlay: None,
            detail: None,
            location: None,
        }
    }
    pub(super) fn overlay_error(
        index: usize,
        path: &std::path::Path,
        error: Option<&anyhow::Error>,
    ) -> anyhow::Error {
        use SettingsLoadFailureKind as Kind;
        use std::io::ErrorKind;
        let mut failure = error
            .and_then(|err| err.downcast_ref::<Self>())
            .cloned()
            .unwrap_or_else(|| Self::new(Kind::OverlayUnavailable));
        failure.overlay = Some(index + 1);
        failure.detail = if let Some(error) = error {
            if let Some(location) = error.downcast_ref::<crate::schema::SchemaLocation>() {
                Some(location.0.clone())
            } else if let Some(io) = error.downcast_ref::<std::io::Error>() {
                // Windows can report PermissionDenied when opening a directory.
                // Metadata is only a diagnostic after failure, never a read authorization.
                let reason = match io.kind() {
                    ErrorKind::IsADirectory => "expected a file but received a directory",
                    ErrorKind::PermissionDenied if path.is_dir() => {
                        failure.kind = Kind::OverlayUnavailable;
                        "expected a file but received a directory"
                    }
                    ErrorKind::PermissionDenied => "permission denied while reading the file",
                    ErrorKind::InvalidData => "expected a UTF-8 settings file",
                    _ => "cannot read settings file",
                };
                Some(reason.to_owned())
            } else {
                None
            }
        } else {
            Some("settings file does not exist".to_owned())
        };
        if let Some((_, line, column)) = failure.location {
            failure.location = Some(("settings overlay", line, column));
        }
        // Discard the raw chain at the overlay boundary, including arbitrary
        // property names, private values and filesystem paths.
        anyhow::Error::new(failure)
    }
    pub const fn code(&self) -> &'static str {
        match self.kind {
            SettingsLoadFailureKind::Parse => "settings_parse_failed",
            SettingsLoadFailureKind::Schema => "settings_schema_invalid",
            SettingsLoadFailureKind::PrivateAccess => "config_private_access",
            SettingsLoadFailureKind::OverlayUnavailable => "settings_overlay_unavailable",
        }
    }
}
impl std::fmt::Display for SettingsLoadFailure {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(self.code())?;
        if let Some((layer, line, column)) = self.location {
            write!(out, " in {layer} at line {line}, column {column}")?;
        }
        if let Some(index) = self.overlay {
            write!(out, " in overlay (--settings-file #{index})")?;
            if let Some(detail) = &self.detail {
                write!(out, " {detail}")?;
            }
            out.write_str(". Check with `kcoder --settings-file <PATH> config validate`.")?;
        }
        Ok(())
    }
}
impl std::error::Error for SettingsLoadFailure {}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classification_is_an_actual_boundary_context_without_guessing_raw_messages() {
        let error = anyhow::anyhow!("owned raw detail")
            .context(SettingsLoadFailure::new(SettingsLoadFailureKind::Parse));
        assert_eq!(
            error.downcast_ref::<SettingsLoadFailure>().unwrap().kind,
            SettingsLoadFailureKind::Parse
        );
        assert!(
            anyhow::anyhow!("settings_parse_failed")
                .downcast_ref::<SettingsLoadFailure>()
                .is_none()
        );
        assert_eq!(
            SettingsLoadFailure::new(SettingsLoadFailureKind::PrivateAccess).code(),
            "config_private_access"
        );
    }
}
