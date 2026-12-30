use super::*;
use kcoder_skills::{SkillStoreError, SkillStoreFaultInjector};
use std::sync::Arc;

struct Interrupt(&'static str);

impl SkillStoreFaultInjector for Interrupt {
    fn check(&self, point: &'static str) -> std::result::Result<(), SkillStoreError> {
        if point == self.0 {
            return Err(SkillStoreError::Io {
                context: "synthetic interruption".into(),
                source: std::io::Error::other("fixture"),
            });
        }
        Ok(())
    }
}

#[test]
fn interrupted_skill_archive_requires_the_original_durable_receipt() {
    for (point, committed) in [
        ("before_journal_prepared", false),
        ("journal_prepared", false),
        ("before_journal_publishing", false),
        ("content_published", true),
        ("metadata_published", true),
        ("before_commit_append", true),
        ("after_commit_append", true),
        ("before_journal_committed", true),
        ("journal_committed", true),
    ] {
        let root = tempfile::tempdir().unwrap();
        let name = String::from("sample");
        let package = SkillPackage {
            name: name.clone(),
            files: vec![SkillPackageFile {
                relative_path: "SKILL.md".into(),
                content: b"---\nname: sample\ndescription: Offline fixture\n---\nStatic content.\n"
                    .to_vec(),
                executable: false,
            }],
        };
        let store = SkillStore::open(&root.path().join("skills")).unwrap();
        let revision = kcoder_skills::canonical_package_revision(&package).unwrap();
        store
            .commit(skill_request(
                "plan-test",
                SkillOperationKind::Install,
                SkillMutation::PutPackage {
                    package,
                    expected: ExpectedSkillRevision::Absent,
                },
            ))
            .unwrap();
        let interrupted = store.with_fault_injector(Arc::new(Interrupt(point)));
        let result = archive_skill(&interrupted, "plan-test", &name, &revision);
        let restored = SkillStore::open(&root.path().join("skills")).unwrap();
        let original = restored.receipt("undo-plan-test").unwrap();
        assert_eq!(original.is_some(), committed, "{point}");
        assert_eq!(result.is_ok(), committed, "{point}");
        if committed {
            assert!(restored.current_revision(&name).unwrap().is_none());
            archive_skill(&restored, "plan-test", &name, &revision).unwrap();
            assert_eq!(restored.receipt("undo-plan-test").unwrap(), original);
            assert!(archive_skill(&restored, "plan-test", "other", &revision).is_err());
            let wrong_revision = SkillRevision("0".repeat(64));
            assert!(archive_skill(&restored, "plan-test", &name, &wrong_revision).is_err());
            assert_eq!(restored.receipt("undo-plan-test").unwrap(), original);
        } else {
            assert_eq!(restored.current_revision(&name).unwrap(), Some(revision));
        }
    }
}
