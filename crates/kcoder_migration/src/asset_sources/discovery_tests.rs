use super::*;
use crate::discovery::{DiscoveryRoots, SourceRegistry};
use std::{
    cell::{Cell, RefCell},
    fs,
};

thread_local! {
    static ROOT_CHECKS: Cell<usize> = const { Cell::new(0) };
    static REPLACE_AT: RefCell<Option<(usize, PathBuf)>> = const { RefCell::new(None) };
}

pub(super) fn root_check() {
    let count = ROOT_CHECKS.get() + 1;
    ROOT_CHECKS.set(count);
    REPLACE_AT.with_borrow_mut(|swap| {
        if swap.as_ref().is_some_and(|(at, _)| *at == count) {
            let (_, root) = swap.take().unwrap();
            fs::rename(&root, root.with_file_name("old-skills")).unwrap();
            fs::create_dir(root).unwrap();
        }
    });
}

fn registry(home: &Path) -> SourceRegistry {
    SourceRegistry::new(DiscoveryRoots {
        home: home.to_owned(),
        claude_config_dir: None,
        codex_home: None,
        project: None,
    })
}

fn package(root: &Path, key: &str) {
    let path = root.join(key);
    fs::create_dir_all(&path).unwrap();
    fs::write(
        path.join("SKILL.md"),
        format!(
            "---\nname: {key}\ndescription: Review only supplied static material\n---\nExample\n"
        ),
    )
    .unwrap();
    fs::write(path.join("note.txt"), "support").unwrap();
}

fn discover(
    registry: &mut SourceRegistry,
    kind: MigrationSourceKind,
) -> (String, AssetBundleBinding) {
    let (found, problems) = registry.discover(&[kind], false);
    assert!(problems.is_empty());
    let source = found
        .iter()
        .find(|source| source.categories == [Category::Skill])
        .unwrap();
    assert_eq!(source.format_revision, "asset-bundle/v1");
    (
        source.source_id.clone(),
        registry.selected_asset(&source.source_id).unwrap(),
    )
}

#[test]
fn local_discovery_checks_every_package_boundary_without_duplicate_root_walks() {
    let home = tempfile::tempdir().unwrap();
    let skills = home.path().join(".claude/skills");
    for i in 0..16 {
        package(&skills, &format!("demo-{i:03}"));
    }
    let mut registry = registry(home.path());
    ROOT_CHECKS.set(0);
    let (id, binding) = discover(&mut registry, MigrationSourceKind::ClaudeCode);
    assert_eq!(binding.fingerprints.len(), 16);
    // One enumeration, one initial read and one fresh root check after each package.
    assert_eq!(ROOT_CHECKS.get(), 18);
    ROOT_CHECKS.set(0);
    let (repeat, current) = discover(&mut registry, MigrationSourceKind::ClaudeCode);
    assert_eq!(repeat, id);
    assert_eq!(current, binding);
    assert_eq!(ROOT_CHECKS.get(), 18);
}

#[test]
fn local_skill_grants_match_full_inventory_and_preserve_blocking_issues() {
    for (kind, folder) in [
        (MigrationSourceKind::ClaudeCode, ".claude/skills"),
        (MigrationSourceKind::Codex, ".agents/skills"),
    ] {
        let home = tempfile::tempdir().unwrap();
        let skills = home.path().join(folder);
        for key in ["good", "review", "private", "missing", "linked"] {
            package(&skills, key);
        }
        fs::write(
            skills.join("AGENTS.override.md"),
            "not an instruction source",
        )
        .unwrap();
        fs::write(
            skills.join("review/SKILL.md"),
            "---\nunsupported: true\n---\n",
        )
        .unwrap();
        fs::write(skills.join("private/.env"), "synthetic").unwrap();
        fs::remove_file(skills.join("missing/SKILL.md")).unwrap();
        fs::hard_link(
            skills.join("linked/note.txt"),
            home.path().join("pinned-note"),
        )
        .unwrap();
        let (expected, inventory) = AssetBundleBinding::capture(
            &skills,
            kind,
            Category::Skill,
            ImportedContextScope::Global,
            true,
        )
        .unwrap()
        .freeze()
        .unwrap();
        let mut registry = registry(home.path());
        let (id, binding) = discover(&mut registry, kind);
        assert_eq!(binding, expected);
        assert_eq!(binding.inventory().unwrap(), inventory);
        assert_eq!(binding.fingerprints.len(), 2);
        assert_eq!(inventory.items.len(), 5);
        for item in &inventory.items {
            let name = item.preview.source_name.as_str();
            if name == "good" {
                assert_eq!(item.preview.status, Status::Discovered);
                assert!(item.preview.selected_by_default);
            } else {
                assert_eq!(item.preview.status, Status::RequiresAction);
                assert!(!item.preview.selected_by_default);
                let expected_code = if name == "private" {
                    Code::SecretExcluded
                } else {
                    Code::RequiresReview
                };
                assert_eq!(item.preview.issues[0].code, expected_code);
            }
        }
        fs::write(skills.join("good/note.txt"), "changed support").unwrap();
        assert!(binding.read("good").is_err());
        let changed = binding.inventory().unwrap();
        let good = changed
            .items
            .iter()
            .find(|i| i.preview.source_name == "good")
            .unwrap();
        assert_eq!(good.preview.issues[0].code, Code::SourceChanged);
        let (new_id, fresh) = discover(&mut registry, kind);
        assert_ne!(new_id, id);
        assert!(fresh.read("good").is_ok());
    }
}

#[test]
fn replacing_the_root_after_the_last_package_invalidates_discovery() {
    let home = tempfile::tempdir().unwrap();
    let skills = home.path().join(".claude/skills");
    package(&skills, "demo");
    let mut registry = registry(home.path());
    ROOT_CHECKS.set(0);
    REPLACE_AT.with_borrow_mut(|swap| *swap = Some((3, skills.clone())));
    let (sources, problems) = registry.discover(&[MigrationSourceKind::ClaudeCode], false);
    assert!(sources.iter().all(|s| s.scope != "user-skills"));
    assert!(problems.iter().any(
        |p| p.scope == "user-skills" && p.code == "migration_source_unreadable_or_unsupported"
    ));
    assert!(skills.with_file_name("old-skills").is_dir());
}

#[test]
fn skill_discovery_and_full_scan_stop_at_the_same_source_byte_budget() {
    let home = tempfile::tempdir().unwrap();
    let skills = home.path().join(".claude/skills");
    let payload = vec![b'a'; 1024 * 1024];
    for i in 0..33 {
        let key = format!("budget-{i:03}");
        package(&skills, &key);
        fs::write(skills.join(key).join("note.txt"), &payload).unwrap();
    }
    let mut registry = registry(home.path());
    let (_, binding) = discover(&mut registry, MigrationSourceKind::ClaudeCode);
    let (original, inventory) = AssetBundleBinding::capture(
        &skills,
        MigrationSourceKind::ClaudeCode,
        Category::Skill,
        ImportedContextScope::Global,
        true,
    )
    .unwrap()
    .freeze()
    .unwrap();
    assert_eq!(binding, original);
    assert_eq!(binding.fingerprints.len(), 32);
    assert_eq!(
        inventory.items[32].preview.issues[0].code,
        Code::BudgetExceeded
    );
    assert!(!inventory.items[32].preview.selected_by_default);
    assert!(binding.read("budget-032").is_err());
}

#[test]
fn explicit_skill_roots_keep_their_additional_binding_and_ordinary_inventory_path() {
    let home = tempfile::tempdir().unwrap();
    let skills = home.path().join("skills");
    let kind = MigrationSourceKind::ClaudeCode;
    package(&skills, "first");
    package(&skills, "second");
    let selected =
        crate::selected_source_root::SelectedRootBinding::capture(home.path(), kind).unwrap();
    let (expected, inventory) = AssetBundleBinding::capture(
        &skills,
        kind,
        Category::Skill,
        ImportedContextScope::Global,
        true,
    )
    .unwrap()
    .with_selected_root(Some(selected.clone()))
    .unwrap()
    .freeze()
    .unwrap();
    ROOT_CHECKS.set(0);
    let (binding, revision) = AssetBundleBinding::capture_for_discovery(
        &skills,
        kind,
        Category::Skill,
        ImportedContextScope::Global,
        true,
        Some(selected),
    )
    .unwrap();
    assert_eq!(ROOT_CHECKS.get(), 5);
    assert_eq!(expected, binding);
    assert_eq!(revision, inventory.adapter_revision);
    assert_eq!(binding.inventory().unwrap(), inventory);
    fs::rename(&skills, home.path().join("original")).unwrap();
    package(&skills, "first");
    assert!(binding.read("first").is_err());
}

#[test]
fn codex_instruction_override_keeps_its_semantic_review() {
    let home = tempfile::tempdir().unwrap();
    let instructions = home.path().join("AGENTS.md");
    fs::write(&instructions, "Review only.").unwrap();
    let captured = AssetBundleBinding::capture(
        &instructions,
        MigrationSourceKind::Codex,
        Category::Instructions,
        ImportedContextScope::Global,
        false,
    )
    .unwrap();
    assert!(
        captured.inventory().unwrap().items[0]
            .preview
            .selected_by_default
    );
    fs::write(home.path().join("AGENTS.override.md"), "Override").unwrap();
    let override_inventory = captured.inventory().unwrap();
    assert_eq!(
        override_inventory.items[0].preview.issues[0].code,
        Code::RequiresReview
    );
    assert!(!override_inventory.items[0].preview.selected_by_default);
}
