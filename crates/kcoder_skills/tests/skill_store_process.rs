use kcoder_skills::{
    ExpectedSkillRevision, SkillCommitRequest, SkillMetadataDelta, SkillMetadataPatch,
    SkillMutation, SkillMutationActor, SkillOperationKind, SkillPackage, SkillPackageFile,
    SkillRevision, SkillStore, SkillStoreError, canonical_package_revision,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

const BUILTIN_BATCH_OPERATION: &str = "process-builtin-batch-update";
const BUILTIN_BATCH_SIZE: usize = 45;
const BUILTIN_DURABLE_MOVES: usize = 33;

struct ExitAtFault {
    point: &'static str,
    remaining: AtomicUsize,
}

impl ExitAtFault {
    fn new(point: &'static str, hit: usize) -> Self {
        Self {
            point,
            remaining: AtomicUsize::new(hit),
        }
    }
}

impl kcoder_skills::SkillStoreFaultInjector for ExitAtFault {
    fn check(&self, point: &'static str) -> Result<(), SkillStoreError> {
        if point == self.point && self.remaining.fetch_sub(1, Ordering::Relaxed) == 1 {
            std::process::exit(73);
        }
        Ok(())
    }
}

fn package(name: &str, body: &str) -> SkillPackage {
    SkillPackage {
        name: name.to_string(),
        files: vec![SkillPackageFile {
            relative_path: PathBuf::from("SKILL.md"),
            content: format!("---\nname: {name}\ndescription: Process test\n---\n\n{body}\n")
                .into_bytes(),
            executable: false,
        }],
    }
}

fn request(operation_id: &str, mutation: SkillMutation) -> SkillCommitRequest {
    SkillCommitRequest {
        operation_id: operation_id.to_string(),
        actor: SkillMutationActor::System {
            component: "process_test".to_string(),
            session_id: None,
        },
        operation: SkillOperationKind::Patch,
        preconditions: Vec::new(),
        mutations: vec![mutation],
        metadata: Default::default(),
    }
}

fn builtin_skill_name(index: usize) -> String {
    format!("fixture-builtin-{index:02}")
}

fn builtin_batch(
    operation_id: &str,
    body: &str,
    indices: impl IntoIterator<Item = usize>,
) -> SkillCommitRequest {
    let mut skills = BTreeMap::new();
    let mutations = indices
        .into_iter()
        .map(|index| {
            let name = builtin_skill_name(index);
            let package = package(&name, body);
            skills.insert(
                name.clone(),
                json!({
                    "content_hash": canonical_package_revision(&package).unwrap().as_str(),
                    "source": format!("skills/{name}/SKILL.md"),
                }),
            );
            SkillMutation::PutPackage {
                package,
                expected: ExpectedSkillRevision::Unconditional,
            }
        })
        .collect();
    SkillCommitRequest {
        operation_id: operation_id.to_string(),
        actor: SkillMutationActor::BuiltinInstaller {
            build_id: "process-test".to_string(),
        },
        operation: SkillOperationKind::BuiltinMaterialize,
        preconditions: Vec::new(),
        mutations,
        metadata: SkillMetadataDelta {
            builtin_manifest: Some(
                serde_json::to_vec(&json!({ "version": 1, "skills": skills })).unwrap(),
            ),
            ..Default::default()
        },
    }
}

#[test]
fn process_worker() {
    let Ok(root) = std::env::var("KCODER_SKILL_STORE_PROCESS_ROOT") else {
        return;
    };
    let barrier = PathBuf::from(std::env::var("KCODER_SKILL_STORE_PROCESS_BARRIER").unwrap());
    while !barrier.exists() {
        std::thread::yield_now();
    }
    let worker = std::env::var("KCODER_SKILL_STORE_PROCESS_WORKER").unwrap();
    let mode =
        std::env::var("KCODER_SKILL_STORE_PROCESS_MODE").unwrap_or_else(|_| "patch".to_string());
    if mode == "log-alias" {
        let store = SkillStore::open(Path::new(&root)).unwrap();
        let outcome = if store
            .commit(request(
                "aliased-log",
                SkillMutation::PutPackage {
                    package: package("demo", "must not publish"),
                    expected: ExpectedSkillRevision::Absent,
                },
            ))
            .is_err()
        {
            "rejected"
        } else {
            "accepted"
        };
        fs::write(
            Path::new(&root)
                .parent()
                .unwrap()
                .join(format!("outcome-{worker}")),
            outcome,
        )
        .unwrap();
        return;
    }
    if mode == "builtin" {
        kcoder_skills::ensure_builtin_skills(Path::new(&root)).unwrap();
        fs::write(
            Path::new(&root)
                .parent()
                .unwrap()
                .join(format!("outcome-{worker}")),
            "committed:builtin",
        )
        .unwrap();
        return;
    }
    if mode == "crash" {
        let store = SkillStore::open(Path::new(&root))
            .unwrap()
            .with_fault_injector(Arc::new(ExitAtFault::new("journal_publishing", 1)));
        let _ = store.commit(request(
            "process-crash-operation",
            SkillMutation::PutPackage {
                package: package("demo", "recovered after crash"),
                expected: ExpectedSkillRevision::Absent,
            },
        ));
        panic!("crash failpoint did not terminate the worker");
    }
    let store = SkillStore::open(Path::new(&root)).unwrap();
    let batch_fault = match mode.as_str() {
        "crash-builtin-batch" => Some(("content_move_published", BUILTIN_DURABLE_MOVES)),
        "crash-builtin-before-progress" => {
            Some(("staged_moved_to_live", BUILTIN_DURABLE_MOVES + 1))
        }
        _ => None,
    };
    if let Some((point, hit)) = batch_fault {
        store
            .with_fault_injector(Arc::new(ExitAtFault::new(point, hit)))
            .commit(builtin_batch(
                BUILTIN_BATCH_OPERATION,
                "updated content",
                1..=BUILTIN_BATCH_SIZE,
            ))
            .unwrap();
        panic!("builtin batch failpoint did not terminate the worker");
    }
    let result = match mode.as_str() {
        "retry-builtin-batch" => store.commit(builtin_batch(
            BUILTIN_BATCH_OPERATION,
            "updated content",
            1..=BUILTIN_BATCH_SIZE,
        )),
        "patch" => {
            let expected = SkillRevision(
                std::env::var("KCODER_SKILL_STORE_PROCESS_REVISION").expect("revision is required"),
            );
            store.commit(request(
                &format!("process-worker-{worker}"),
                SkillMutation::PatchText {
                    name: "demo".to_string(),
                    expected: ExpectedSkillRevision::Exact(expected),
                    relative_path: PathBuf::from("SKILL.md"),
                    old_string: "initial".to_string(),
                    new_string: format!("worker-{worker}"),
                    replace_all: false,
                },
            ))
        }
        "provenance" => {
            let mut patch = SkillMetadataPatch::default();
            patch.update.insert(
                "origin".to_string(),
                Value::String("user_created".to_string()),
            );
            store.commit(SkillCommitRequest {
                operation_id: format!("process-provenance-{worker}"),
                actor: SkillMutationActor::System {
                    component: "process_test".to_string(),
                    session_id: None,
                },
                operation: SkillOperationKind::MetadataOnly,
                preconditions: Vec::new(),
                mutations: Vec::new(),
                metadata: SkillMetadataDelta {
                    provenance: BTreeMap::from([(format!("skill-{worker}"), patch)]),
                    ..Default::default()
                },
            })
        }
        "idempotent" => store.commit(request(
            "process-shared-operation",
            SkillMutation::PutPackage {
                package: package("demo", "shared"),
                expected: ExpectedSkillRevision::Absent,
            },
        )),
        "different" => store.commit(request(
            &format!("process-different-{worker}"),
            SkillMutation::PutPackage {
                package: package(&format!("demo-{worker}"), worker.as_str()),
                expected: ExpectedSkillRevision::Absent,
            },
        )),
        other => panic!("unknown worker mode: {other}"),
    };
    let outcome = match result {
        Ok(receipt) => format!("committed:{}", receipt.transaction_id),
        Err(SkillStoreError::Conflict { .. }) => "conflict".to_string(),
        Err(error) => panic!("unexpected worker error: {error}"),
    };
    fs::write(
        Path::new(&root)
            .parent()
            .unwrap()
            .join(format!("outcome-{worker}")),
        outcome,
    )
    .unwrap();
}

fn spawn_workers(root: &Path, barrier: &Path, mode: &str) -> Vec<Child> {
    ["a", "b"]
        .into_iter()
        .map(|worker| spawn_worker(root, barrier, worker, mode))
        .collect()
}

fn spawn_worker(root: &Path, barrier: &Path, worker: &str, mode: &str) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "process_worker", "--nocapture"])
        .env("KCODER_SKILL_STORE_PROCESS_ROOT", root)
        .env("KCODER_SKILL_STORE_PROCESS_BARRIER", barrier)
        .env("KCODER_SKILL_STORE_PROCESS_WORKER", worker)
        .env("KCODER_SKILL_STORE_PROCESS_MODE", mode)
        .spawn()
        .unwrap()
}

fn release_and_wait(barrier: &Path, children: Vec<Child>) {
    fs::write(barrier, b"go").unwrap();
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
}

#[test]
fn two_processes_cannot_lose_an_update() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("skills");
    let store = SkillStore::open(&root).unwrap();
    store
        .commit(request(
            "process-initial",
            SkillMutation::PutPackage {
                package: package("demo", "initial"),
                expected: ExpectedSkillRevision::Absent,
            },
        ))
        .unwrap();
    let revision = store.current_revision("demo").unwrap().unwrap();
    let barrier = temp.path().join("start");
    let executable = std::env::current_exe().unwrap();
    let mut children = Vec::new();
    for worker in ["a", "b"] {
        children.push(
            Command::new(&executable)
                .args(["--exact", "process_worker", "--nocapture"])
                .env("KCODER_SKILL_STORE_PROCESS_ROOT", &root)
                .env("KCODER_SKILL_STORE_PROCESS_BARRIER", &barrier)
                .env("KCODER_SKILL_STORE_PROCESS_WORKER", worker)
                .env("KCODER_SKILL_STORE_PROCESS_MODE", "patch")
                .env("KCODER_SKILL_STORE_PROCESS_REVISION", revision.as_str())
                .spawn()
                .unwrap(),
        );
    }
    release_and_wait(&barrier, children);

    let outcomes = ["a", "b"]
        .map(|worker| fs::read_to_string(temp.path().join(format!("outcome-{worker}"))).unwrap());
    assert_eq!(
        outcomes
            .iter()
            .filter(|outcome| *outcome == "conflict")
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|outcome| outcome.starts_with("committed:"))
            .count(),
        1
    );
    let content = fs::read_to_string(root.join("demo/SKILL.md")).unwrap();
    assert!(content.contains("worker-a") || content.contains("worker-b"));
}

#[test]
fn two_processes_updating_provenance_keep_both_records() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("skills");
    let barrier = temp.path().join("start");
    let children = spawn_workers(&root, &barrier, "provenance");
    release_and_wait(&barrier, children);

    let provenance: Value =
        serde_json::from_slice(&fs::read(root.join(".provenance.json")).unwrap()).unwrap();
    assert_eq!(provenance["skills"]["skill-a"]["origin"], "user_created");
    assert_eq!(provenance["skills"]["skill-b"]["origin"], "user_created");
}

#[test]
fn operation_id_retry_across_processes_appends_one_commit() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("skills");
    let barrier = temp.path().join("start");
    let children = spawn_workers(&root, &barrier, "idempotent");
    release_and_wait(&barrier, children);

    let a = fs::read_to_string(temp.path().join("outcome-a")).unwrap();
    let b = fs::read_to_string(temp.path().join("outcome-b")).unwrap();
    assert_eq!(a, b, "idempotent retries must return the original receipt");
    assert_eq!(
        fs::read_to_string(root.join(".commits.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[test]
fn two_processes_mutating_different_skills_both_commit() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("skills");
    let barrier = temp.path().join("start");
    let children = spawn_workers(&root, &barrier, "different");
    release_and_wait(&barrier, children);
    assert!(root.join("demo-a/SKILL.md").is_file());
    assert!(root.join("demo-b/SKILL.md").is_file());
    assert_eq!(
        fs::read_to_string(root.join(".commits.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
}

#[test]
fn concurrent_builtin_materialization_is_idempotent() {
    let temp = tempfile::tempdir().unwrap();
    let config = temp.path().join("profile");
    let barrier = temp.path().join("start");
    let children = spawn_workers(&config, &barrier, "builtin");
    release_and_wait(&barrier, children);
    let root = config.join("skills/.builtin");
    assert!(root.join("kcoder-settings/SKILL.md").is_file());
    assert!(root.join(".builtin_manifest").is_file());
    assert_eq!(
        fs::read_to_string(root.join(".commits.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[test]
fn process_crash_releases_lock_and_next_process_recovers_journal() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("skills");
    let barrier = temp.path().join("start");
    let executable = std::env::current_exe().unwrap();
    let mut child = Command::new(&executable)
        .args(["--exact", "process_worker", "--nocapture"])
        .env("KCODER_SKILL_STORE_PROCESS_ROOT", &root)
        .env("KCODER_SKILL_STORE_PROCESS_BARRIER", &barrier)
        .env("KCODER_SKILL_STORE_PROCESS_WORKER", "crash")
        .env("KCODER_SKILL_STORE_PROCESS_MODE", "crash")
        .spawn()
        .unwrap();
    fs::write(&barrier, b"go").unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(73));

    let store = SkillStore::open(&root).unwrap();
    let diagnostics = store.recover().unwrap();
    assert!(diagnostics.iter().any(|diagnostic| {
        matches!(
            diagnostic,
            kcoder_skills::SkillStoreDiagnostic::Recovered { .. }
        )
    }));
    assert!(
        fs::read_to_string(root.join("demo/SKILL.md"))
            .unwrap()
            .contains("recovered after crash")
    );
}

#[test]
fn interrupted_builtin_batch_recovers_the_original_transaction_across_processes() {
    for (mode, live_moves) in [
        ("crash-builtin-batch", BUILTIN_DURABLE_MOVES),
        ("crash-builtin-before-progress", BUILTIN_DURABLE_MOVES + 1),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("profile/skills/.builtin");
        let barrier = temp.path().join("start");
        fs::write(&barrier, b"go").unwrap();
        let store = SkillStore::open(&root).unwrap();
        let seed = store
            .commit(builtin_batch(
                "process-builtin-batch-seed",
                "previous content",
                (1..=BUILTIN_BATCH_SIZE).step_by(2),
            ))
            .unwrap();
        let manifest = root.join(".builtin_manifest");
        let state = root.join(".store-state.json");
        let log = root.join(".commits.jsonl");
        let old_manifest = fs::read(&manifest).unwrap();
        let old_state = fs::read(&state).unwrap();
        let old_log = fs::read(&log).unwrap();

        let exit = spawn_worker(&root, &barrier, "crash", mode).wait().unwrap();
        assert_eq!(exit.code(), Some(73), "{mode}");

        let transactions = root.join(".transactions");
        let (transaction_id, journal) = {
            let mut pending = fs::read_dir(&transactions).unwrap();
            let transaction = pending.next().unwrap().unwrap();
            assert!(pending.next().is_none());
            let id = transaction.file_name().into_string().unwrap();
            let journal: Value =
                serde_json::from_slice(&fs::read(transaction.path().join("journal.json")).unwrap())
                    .unwrap();
            (id, journal)
        };
        let journal = &journal["payload"];
        assert_eq!(journal["phase"], "publishing");
        assert_eq!(journal["operation_id"], BUILTIN_BATCH_OPERATION);
        let moves = journal["moves"].as_array().unwrap();
        assert_eq!(moves.len(), BUILTIN_BATCH_SIZE);
        for (offset, item) in moves.iter().enumerate() {
            let index = offset + 1;
            let name = builtin_skill_name(index);
            assert_eq!(item["name"], name);
            assert_eq!(item["published"], index <= BUILTIN_DURABLE_MOVES);
            let live = root.join(&name).join("SKILL.md");
            let body = if index <= live_moves {
                "updated content"
            } else if index % 2 == 1 {
                "previous content"
            } else {
                assert!(!live.exists(), "unexpected live directory for {name}");
                continue;
            };
            assert_eq!(
                fs::read(live).unwrap(),
                package(&name, body).files[0].content
            );
        }
        let metadata = journal["metadata_files"].as_array().unwrap();
        assert_eq!(metadata.len(), 2);
        assert_eq!(metadata[0]["live"], ".builtin_manifest");
        assert_eq!(metadata[1]["live"], ".store-state.json");
        assert!(metadata.iter().all(|file| file["published"] == false));
        assert_eq!(fs::read(&manifest).unwrap(), old_manifest);
        assert_eq!(fs::read(&state).unwrap(), old_state);
        assert_eq!(fs::read(&log).unwrap(), old_log);

        // A new process uses the normal commit entry to recover and return the
        // durable receipt for the original operation.
        let outcome = root.parent().unwrap().join("outcome-restart");
        assert!(
            spawn_worker(&root, &barrier, "restart", "retry-builtin-batch")
                .wait()
                .unwrap()
                .success()
        );
        assert_eq!(
            fs::read_to_string(&outcome).unwrap(),
            format!("committed:{transaction_id}")
        );
        assert!(fs::read_dir(&transactions).unwrap().next().is_none());
        for index in 1..=BUILTIN_BATCH_SIZE {
            let name = builtin_skill_name(index);
            assert_eq!(
                fs::read(root.join(&name).join("SKILL.md")).unwrap(),
                package(&name, "updated content").files[0].content,
            );
        }
        let new_manifest = fs::read(&manifest).unwrap();
        let new_state = fs::read(&state).unwrap();
        let expected_manifest = builtin_batch(
            BUILTIN_BATCH_OPERATION,
            "updated content",
            1..=BUILTIN_BATCH_SIZE,
        )
        .metadata
        .builtin_manifest
        .unwrap();
        assert_eq!(new_manifest, expected_manifest);
        let state_json: Value = serde_json::from_slice(&new_state).unwrap();
        assert_eq!(state_json["last_transaction_id"], transaction_id);
        assert_eq!(state_json["generation"], seed.generation + 1);

        let new_log = fs::read(&log).unwrap();
        let appended =
            std::str::from_utf8(new_log.strip_prefix(old_log.as_slice()).unwrap()).unwrap();
        let mut commits = appended.lines();
        let commit: Value = serde_json::from_str(commits.next().unwrap()).unwrap();
        assert_eq!(commit["payload"]["transaction_id"], transaction_id);
        assert_eq!(commit["payload"]["operation_id"], BUILTIN_BATCH_OPERATION);
        assert!(commits.next().is_none());

        assert!(
            spawn_worker(&root, &barrier, "retry", "retry-builtin-batch")
                .wait()
                .unwrap()
                .success()
        );
        assert_eq!(
            fs::read_to_string(root.parent().unwrap().join("outcome-retry")).unwrap(),
            fs::read_to_string(outcome).unwrap(),
        );
        assert_eq!(fs::read(&log).unwrap(), new_log);
        assert_eq!(fs::read(&manifest).unwrap(), new_manifest);
        assert_eq!(fs::read(&state).unwrap(), new_state);
    }
}

#[cfg(unix)]
#[test]
fn skill_commit_log_alias_is_rejected_in_a_real_process() {
    for hardlink in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("skills");
        fs::create_dir(&root).unwrap();
        SkillStore::open(&root).unwrap();
        let external = temp.path().join("external");
        fs::write(&external, b"\n").unwrap();
        let log = root.join(".commits.jsonl");
        if hardlink {
            fs::hard_link(&external, &log).unwrap();
        } else {
            std::os::unix::fs::symlink(&external, &log).unwrap();
        }
        let barrier = temp.path().join("start");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "process_worker", "--nocapture"])
            .env("KCODER_SKILL_STORE_PROCESS_ROOT", &root)
            .env("KCODER_SKILL_STORE_PROCESS_BARRIER", &barrier)
            .env("KCODER_SKILL_STORE_PROCESS_WORKER", "alias")
            .env("KCODER_SKILL_STORE_PROCESS_MODE", "log-alias")
            .spawn()
            .unwrap();
        fs::write(&barrier, "go").unwrap();
        assert!(child.wait().unwrap().success());
        assert_eq!(
            fs::read_to_string(temp.path().join("outcome-alias")).unwrap(),
            "rejected"
        );
        assert_eq!(fs::read(&external).unwrap(), b"\n");
        assert!(!root.join("demo/SKILL.md").exists());
    }
}
