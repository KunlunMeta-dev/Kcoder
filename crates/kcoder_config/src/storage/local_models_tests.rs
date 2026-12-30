use super::*;
use crate::storage::inventory::inventory_tree;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;

fn open_root(path: &Path) -> PrivateDirectory {
    PrivateDirectory::open_existing(path).unwrap()
}

fn classify(path: &str) -> Option<&'static LocalModelStorageLeaf> {
    classify_local_model_cache_path(Path::new(path))
}

fn exclusions_for(source: &Path, cache: &Path) -> BTreeSet<PathBuf> {
    persistent_root_local_model_exclusions(source, cache).unwrap()
}

#[test]
fn cache_paths_classify_only_the_exact_owned_leaves_and_their_descendants() {
    let runtimes = classify("local-models/runtimes").unwrap();
    assert_eq!(runtimes.owner, "local-model-runtimes");
    assert_eq!(runtimes.class, LocalModelLeafClass::RebuildableCache);
    let downloads = classify("local-models/downloads/a.part").unwrap();
    assert_eq!(downloads.class, LocalModelLeafClass::Staging);
    let models = classify("local-models/models/org/repo/model.gguf").unwrap();
    assert_eq!(models.owner, "local-model-files");
    assert!(!models.owner_may_remove() && models.excluded_from_copy());
    for unknown in [
        "local-models",
        "local-models/registry.json",
        "local-models/model",
        "other/local-models/models",
        "browser-cache/desktop",
    ] {
        assert!(classify(unknown).is_none(), "{unknown}");
    }
    let default = default_models_directory(Path::new("/cache"));
    assert_eq!(default, Path::new("/cache/local-models/models"));
}

#[test]
fn legacy_cache_copy_excludes_existing_leaf_directories_and_keeps_unknown_entries() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("data");
    let local_models = source.join("tmp/local-models");
    for leaf in ["runtimes/b12774-cpu", "downloads", "models/org/repo"] {
        fs::create_dir_all(local_models.join(leaf)).unwrap();
    }
    let runtime = local_models.join("runtimes/b12774-cpu/llama-server");
    fs::write(runtime, b"runtime").unwrap();
    let model = local_models.join("models/org/repo/model.gguf");
    fs::write(model, b"GGUF model").unwrap();
    fs::write(local_models.join("registry.json"), b"{}").unwrap();
    fs::write(source.join("settings.json"), b"{}").unwrap();

    let exclusions = exclusions_for(&source, &source.join("tmp"));
    let expected = BTreeSet::from([
        PathBuf::from("tmp/local-models/downloads"),
        PathBuf::from("tmp/local-models/models"),
        PathBuf::from("tmp/local-models/runtimes"),
    ]);
    assert_eq!(exclusions, expected);
    let inventory = inventory_tree(&open_root(&source), &exclusions).unwrap();
    validate_local_model_copy_exclusions(&inventory, &exclusions).unwrap();
    let find = |path: &str| {
        inventory
            .entries
            .iter()
            .find(|entry| entry.relative_path == Path::new(path))
    };
    // Excluded subtrees are opaque: their payload is neither listed nor hashed.
    assert!(find("tmp/local-models/models/org/repo/model.gguf").is_none());
    assert!(find("tmp/local-models/runtimes/b12774-cpu").is_none());
    assert!(find("tmp/local-models/models").unwrap().excluded);
    let registry = find("tmp/local-models/registry.json").unwrap();
    assert!(!registry.excluded && registry.sha256.is_some());

    // A different inventory without the exclusions cannot satisfy validation.
    let unexcluded = inventory_tree(&open_root(&source), &BTreeSet::new()).unwrap();
    let rejected = validate_local_model_copy_exclusions(&unexcluded, &exclusions);
    assert!(rejected.is_err());
}

#[test]
fn missing_or_non_directory_leaves_produce_no_exclusion() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("data");
    fs::create_dir_all(source.join("tmp/local-models")).unwrap();
    fs::write(source.join("tmp/local-models/models"), b"not a directory").unwrap();
    assert!(exclusions_for(&source, &temp.path().join("cache")).is_empty());
    let empty = temp.path().join("empty");
    fs::create_dir(&empty).unwrap();
    assert!(exclusions_for(&empty, &empty.join("tmp")).is_empty());
}

#[cfg(unix)]
#[test]
fn linked_leaves_are_never_treated_as_owner_exclusions() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("data");
    let outside = temp.path().join("outside");
    fs::create_dir_all(source.join("tmp/local-models")).unwrap();
    fs::create_dir(&outside).unwrap();
    symlink(&outside, source.join("tmp/local-models/models")).unwrap();
    assert!(exclusions_for(&source, &source.join("tmp")).is_empty());
    // A linked cache parent is not traversed either.
    let linked = temp.path().join("linked");
    fs::create_dir_all(linked.join("real/local-models/models")).unwrap();
    symlink(linked.join("real"), linked.join("tmp")).unwrap();
    assert!(exclusions_for(&linked, &linked.join("tmp")).is_empty());
}

#[test]
fn desktop_settings_are_read_bounded_and_fail_closed() {
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("settings.json");
    assert_eq!(read_configured_models_directory(&file).unwrap(), None);

    let models = temp.path().join("models");
    let document = serde_json::json!({
        "version": 1,
        "revision": 3,
        "modelsDirectory": { "path": models, "origin": "user" },
        "downloadSource": "auto",
    });
    fs::write(&file, serde_json::to_vec(&document).unwrap()).unwrap();
    let configured = read_configured_models_directory(&file).unwrap();
    assert_eq!(configured, Some(models));

    fs::write(&file, br#"{"version":1,"revision":1}"#).unwrap();
    assert_eq!(read_configured_models_directory(&file).unwrap(), None);

    for invalid in [
        br#"{"version":2,"modelsDirectory":{"path":"/m","origin":"user"}}"#.to_vec(),
        br#"{"version":1,"modelsDirectory":{"path":"relative","origin":"user"}}"#.to_vec(),
        br#"{"version":1,"modelsDirectory":{"path":"/m","origin":"guess"}}"#.to_vec(),
        b"{not json".to_vec(),
        vec![b' '; (SETTINGS_LIMIT + 1) as usize],
    ] {
        fs::write(&file, invalid).unwrap();
        assert!(read_configured_models_directory(&file).is_err());
    }
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    assert!(read_configured_models_directory(&file).is_err());
}
