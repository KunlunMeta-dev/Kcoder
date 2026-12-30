//! Reject directory names that could be merged by a Windows staging tree.
use anyhow::Result;
use kcoder_config::PrivateDirectory;
#[cfg(any(windows, test))]
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
};
use std::{fmt, path::Path};

#[derive(Debug)]
pub(super) struct PackedPathAlias;

impl fmt::Display for PackedPathAlias {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("snapshot directory aliases cannot be represented by packed capture")
    }
}

impl std::error::Error for PackedPathAlias {}

#[derive(Default)]
pub(super) struct PackedDirectoryAliases {
    #[cfg(any(windows, test))]
    identities: HashSet<String>,
    #[cfg(any(windows, test))]
    by_folded_name: HashMap<String, (PathBuf, String)>,
}

impl PackedDirectoryAliases {
    /// Observe each freshly opened directory prefix relative to the workspace.
    pub(super) fn observe(&mut self, relative: &Path, directory: &PrivateDirectory) -> Result<()> {
        #[cfg(windows)]
        self.observe_identity(relative, directory.directory_identity()?)?;
        #[cfg(not(windows))]
        let _ = (relative, directory);
        Ok(())
    }

    #[cfg(any(windows, test))]
    fn observe_identity(&mut self, relative: &Path, identity: String) -> Result<()> {
        let name = relative.to_str().ok_or(PackedPathAlias)?;
        // Fold common case aliases conservatively. The native identity check
        // also catches other spellings of the same directory, such as 8.3 names.
        let folded = name.replace('\\', "/").to_uppercase();
        if let Some((previous_name, previous_identity)) = self.by_folded_name.get(&folded) {
            if previous_name.as_path() == relative && *previous_identity == identity {
                return Ok(());
            }
            return Err(PackedPathAlias.into());
        }
        if !self.identities.insert(identity.clone()) {
            return Err(PackedPathAlias.into());
        }
        self.by_folded_name
            .insert(folded, (relative.to_path_buf(), identity));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_directory_aliases_reject_spelling_and_identity_collisions() {
        let mut aliases = PackedDirectoryAliases::default();
        for (path, id) in [("Project/Reports", "a"), ("Project/Reports", "a")] {
            aliases
                .observe_identity(Path::new(path), id.into())
                .unwrap();
        }
        for (path, id) in [
            ("project/reports", "b"),
            ("PROJECT/REPORT~1", "a"),
            ("Project/Reports", "c"),
        ] {
            let error = aliases
                .observe_identity(Path::new(path), id.into())
                .unwrap_err();
            assert!(error.is::<PackedPathAlias>());
        }
        aliases
            .observe_identity(Path::new("Project/Other"), "b".into())
            .unwrap();
    }
}
