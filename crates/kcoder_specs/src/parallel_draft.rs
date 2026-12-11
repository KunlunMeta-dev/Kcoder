//! Read and verify the exact change files delegated to parallel draft workers.
use crate::{
    checked_change_dir, parse_delta, validation::validate_requirement_structure,
    workspace_paths::validate_change_name,
};
use anyhow::{Context, Result, ensure};
use kcoder_config::PrivateDirectory;
use std::{
    collections::BTreeSet,
    ffi::OsStr,
    path::{Path, PathBuf},
};

pub struct DraftTarget {
    pub domain: String,
    pub relative_path: String,
    change_dir: PathBuf,
    change_identity: String,
    previous_identity: Option<String>,
}

const MAX_DRAFT_BYTES: u64 = 8 * 1024 * 1024;

pub fn prepare_parallel_drafts(
    cwd: &Path,
    name: &str,
    domains: &[String],
) -> Result<(String, Vec<DraftTarget>)> {
    ensure!(!domains.is_empty(), "at least one domain is required");
    ensure!(
        !name.eq_ignore_ascii_case("archive"),
        "expected an active spec change"
    );
    let change_dir = checked_change_dir(cwd, name)?;
    let dir = PrivateDirectory::open_existing(&change_dir)?;
    let change_identity = dir.directory_identity()?;
    let snapshot =
        dir.read_source_document_snapshot(OsStr::new("proposal.md"), MAX_DRAFT_BYTES, || true)?;
    let proposal = std::str::from_utf8(snapshot.bytes())?.to_owned();
    let mut seen = BTreeSet::new();
    let mut targets = Vec::new();
    for domain in domains {
        let domain = domain.trim();
        validate_change_name(domain).with_context(|| format!("invalid spec domain {domain:?}"))?;
        ensure!(
            seen.insert(domain.to_lowercase()),
            "duplicate spec domain {domain}"
        );
        let mut target = DraftTarget {
            domain: domain.to_owned(),
            relative_path: format!(".kcoder/specs/changes/{name}/specs/{domain}/spec.md"),
            change_dir: change_dir.clone(),
            change_identity: change_identity.clone(),
            previous_identity: None,
        };
        match target.snapshot() {
            Ok(snapshot) => target.previous_identity = Some(snapshot.identity_sha256),
            Err(error)
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|err| err.kind() == std::io::ErrorKind::NotFound) => {}
            Err(error) => return Err(error),
        }
        targets.push(target);
    }
    Ok((proposal, targets))
}

impl DraftTarget {
    fn snapshot(&self) -> Result<kcoder_config::SourceDocumentSnapshot> {
        let open = || {
            PrivateDirectory::reopen_with_identity(&self.change_dir, &self.change_identity)?
                .open_child(OsStr::new("specs"), false)?
                .open_child(OsStr::new(&self.domain), false)
        };
        let directory = open()?;
        let snapshot = directory.read_source_document_snapshot(
            OsStr::new("spec.md"),
            MAX_DRAFT_BYTES,
            || true,
        )?;
        ensure!(
            open()?.directory_identity()? == directory.directory_identity()?,
            "draft directory changed during verification"
        );
        Ok(snapshot)
    }

    pub fn verify(&self) -> Result<()> {
        let snapshot = self
            .snapshot()
            .with_context(|| format!("cannot read {}", self.relative_path))?;
        ensure!(
            self.previous_identity.as_ref() != Some(&snapshot.identity_sha256),
            "draft was unchanged"
        );
        let delta = parse_delta(std::str::from_utf8(snapshot.bytes())?)?;
        ensure!(
            !(delta.added.is_empty()
                && delta.modified.is_empty()
                && delta.removed.is_empty()
                && delta.renamed.is_empty()),
            "draft contains no requirement operations"
        );
        let mut errors = Vec::new();
        for requirement in delta.added.iter().chain(&delta.modified) {
            validate_requirement_structure(&self.domain, requirement, &mut errors);
        }
        ensure!(errors.is_empty(), "{}", errors.join("; "));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const CONTENT: &str = "## ADDED Requirements\n\n### Requirement: Label color\nThe label SHALL use blue.\n\n#### Scenario: Default color\n- WHEN the label is opened\n- THEN blue is shown\n";

    #[test]
    fn parallel_draft_checks_only_current_valid_worker_artifacts() {
        let workspace = tempfile::tempdir().unwrap();
        crate::init(workspace.path()).unwrap();
        let change = crate::new_change(workspace.path(), "colors", None).unwrap();
        let domains = vec!["palette".to_owned(), "labels".to_owned()];
        let (_, targets) = prepare_parallel_drafts(workspace.path(), "colors", &domains).unwrap();
        let path = workspace.path().join(&targets[0].relative_path);
        assert!(targets[0].verify().is_err());
        fs::create_dir(path.parent().unwrap()).unwrap();
        fs::write(&path, "Plain text with no delta operations.").unwrap();
        assert!(targets[0].verify().is_err());
        fs::write(&path, CONTENT).unwrap();
        targets[0].verify().unwrap();
        assert!(targets[1].verify().is_err());
        let (_, retry) = prepare_parallel_drafts(workspace.path(), "colors", &domains).unwrap();
        assert!(retry[0].verify().is_err());
        // A legitimate rewrite of identical content must not force wording changes.
        fs::rename(&path, change.join("previous.md")).unwrap();
        fs::write(&path, CONTENT).unwrap();
        retry[0].verify().unwrap();
    }

    #[test]
    fn parallel_draft_rejects_invalid_or_aliased_domains_before_spawning() {
        let workspace = tempfile::tempdir().unwrap();
        crate::init(workspace.path()).unwrap();
        crate::new_change(workspace.path(), "colors", None).unwrap();
        for domains in [
            vec!["../other"],
            vec!["x/y"],
            vec!["palette", "Palette"],
            vec![" "],
            vec![],
        ] {
            let domains = domains.into_iter().map(str::to_owned).collect::<Vec<_>>();
            assert!(prepare_parallel_drafts(workspace.path(), "colors", &domains).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn parallel_draft_does_not_read_linked_outputs() {
        let workspace = tempfile::tempdir().unwrap();
        crate::init(workspace.path()).unwrap();
        let change = crate::new_change(workspace.path(), "colors", None).unwrap();
        let domains = vec!["labels".to_owned()];
        let (_, target) = prepare_parallel_drafts(workspace.path(), "colors", &domains).unwrap();
        let target_path = workspace.path().join(&target[0].relative_path);
        fs::create_dir(target_path.parent().unwrap()).unwrap();
        let external = change.join("unrelated.md");
        fs::write(&external, CONTENT).unwrap();
        std::os::unix::fs::symlink(&external, &target_path).unwrap();
        assert!(target[0].verify().is_err());
        assert!(prepare_parallel_drafts(workspace.path(), "colors", &domains).is_err());
        fs::remove_file(&target_path).unwrap();
        fs::hard_link(external, &target_path).unwrap();
        assert!(target[0].verify().is_err());
    }
}
