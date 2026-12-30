//! In-place format changes are distinct from relocating a physical profile.
use super::*;
use serde_json::json;
use std::{ffi::OsStr, fs, process::Command};

fn scope() -> WorkScope {
    WorkScope {
        account_id: "owner".into(),
        target_id: "local".into(),
        workspace_id: "ws".into(),
    }
}

fn source(name: &str) -> WorkInputSource {
    WorkInputSource {
        kind: "foreground".into(),
        instance_id: "local".into(),
        conversation_id: name.into(),
    }
}

fn root() -> WorkIdentity {
    WorkIdentity {
        scope: scope(),
        work_id: "root".into(),
    }
}

fn fixture() -> Result<(kcoder_config::PrivateTempDir, ContinuousWorkStore)> {
    let tmp = kcoder_config::create_private_temp_dir("team-format")?;
    let store = ContinuousWorkStore::open_or_create(tmp.path())?;
    for name in ["root", "node", "other"] {
        let work = serde_json::from_value(json!({
            "schemaVersion":1, "identity":{"scope":scope(), "workId":name},
            "origin":{"kind":"foreground","initialAttempt":{"threadId":name,"turnId":"turn","attemptId":"first"}},
            "linkedThreadIds":[name], "phase":"pending",
            "revision":{"revision":1,"requirementsRevision":1,"controlEpoch":0,"ownerEpoch":0,
                "acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}
        }))?;
        store.admit(
            &scope(),
            work,
            &source(name),
            &format!("initial-{name}"),
            json!({"text":"original"}),
            vec![],
        )?;
    }
    Ok((tmp, store))
}

#[test]
fn studio_projects_keep_ordinary_access_without_reclassifying_a_pilot() -> Result<()> {
    let (dir, store) = fixture()?;
    let original = bytes(&store)?;
    let studio = store.with_studio_projects();
    assert_eq!(bytes(&studio)?, original);
    assert!(ContinuousWorkStore::open_studio_for_recovery(dir.path())?.is_none());
    save(&studio)?;
    let upgraded = bytes(&studio)?;
    assert_eq!(parse_data(&upgraded)?.version, 3);
    ContinuousWorkStore::check_ordinary_profile(dir.path())?;
    check_draft(&ContinuousWorkStore::open_studio_for_recovery(dir.path())?.unwrap())?;
    let reopened = ContinuousWorkStore::open_existing(dir.path())?.unwrap();
    check_draft(&reopened)?;
    save(&reopened)?;
    assert_eq!(bytes(&reopened)?, upgraded);

    let (private_dir, pilot) = fixture()?;
    save(&pilot)?;
    let private = bytes(&pilot)?;
    save(&pilot.with_studio_projects())?;
    assert!(ContinuousWorkStore::check_ordinary_profile(private_dir.path()).is_err());
    assert!(ContinuousWorkStore::open_studio_for_recovery(private_dir.path()).is_err());
    assert_eq!(
        bytes(&ContinuousWorkStore::open_existing(private_dir.path())?.unwrap())?,
        private
    );
    Ok(())
}

fn save(store: &ContinuousWorkStore) -> Result<()> {
    store.team_command(
        &root(),
        "root",
        "save",
        TeamCommand::Save {
            title: "review".into(),
            graph_id: None,
            revision: None,
            nodes: serde_json::from_value(json!([{
                "nodeId":"check", "sourceThreadId":"node", "workId":"node", "dependsOn":[]
            }]))?,
        },
    )?;
    Ok(())
}

fn bytes(store: &ContinuousWorkStore) -> Result<Vec<u8>> {
    store.namespace.read(|data| Ok(data.to_vec()))
}

fn assert_no_upgrade(store: &ContinuousWorkStore) -> Result<()> {
    let before = bytes(store)?;
    assert_eq!(parse_data(&before)?.version, 1);
    assert!(
        save(store).is_err(),
        "a blocked format upgrade wrote a graph"
    );
    assert_eq!(bytes(store)?, before);
    assert!(store.team_list(&root(), "root")?.is_empty());
    assert!(
        store
            .team_operation(&root(), "root", "team/plan/save", "save")?
            .is_none()
    );
    assert!(store.active_claim(&scope(), "node")?.is_none());
    Ok(())
}

#[test]
fn future_data_outside_the_graph_stays_readable_but_cannot_upgrade() -> Result<()> {
    let (tmp, store) = fixture()?;
    let mut data = parse_data(&bytes(&store)?)?;
    let key = work_key(&WorkIdentity {
        scope: scope(),
        work_id: "other".into(),
    })?;
    data.works.get_mut(&key).unwrap().record["future"] = json!(true);
    let directory =
        kcoder_config::PrivateDirectory::open_existing(&tmp.path().join("continuous-work.v1"))?;
    directory.atomic_replace(OsStr::new("state.json"), &serde_json::to_vec(&data)?)?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(
        reopened.read_work(&scope(), "other")?.unwrap().extensions["future"],
        true
    );
    assert_no_upgrade(&reopened)
}

#[test]
fn damaged_committed_payload_blocks_first_team_write() -> Result<()> {
    let (tmp, store) = fixture()?;
    let (receipt, _) = store
        .read_input(&scope(), "other", &source("other"), "initial-other")?
        .unwrap();
    let directory =
        kcoder_config::PrivateDirectory::open_existing(&tmp.path().join("continuous-work.v1"))?;
    directory.atomic_replace(OsStr::new(&receipt.payload_ref), br#"{"text":"differnt"}"#)?;
    assert_no_upgrade(&store)
}

#[test]
fn active_v1_claim_blocks_upgrade_until_settled() -> Result<()> {
    let (_tmp, store) = fixture()?;
    store.claim(
        &scope(),
        "other",
        1,
        0,
        "old-owner",
        "other",
        ClaimTrigger::Input,
    )?;
    assert_no_upgrade(&store)?;
    store.release_claim(
        &scope(),
        "other",
        "old-owner",
        1,
        ClaimSettlement::Abandoned,
    )?;
    save(&store)
}

#[test]
fn pending_publication_blocks_upgrade_across_process_restart() -> Result<()> {
    const VAR: &str = "KCODER_TEST_TEAM_FORMAT_PAYLOAD";
    if let Some(profile) = std::env::var_os(VAR) {
        let store = ContinuousWorkStore::open_existing(Path::new(&profile))?.unwrap();
        crash_after_next_payload_for_test();
        store.accept_input(
            &scope(),
            "other",
            &source("other"),
            1,
            "extra",
            "req-extra",
            WorkInputKind::Requirement,
            json!({"text":"unconfirmed"}),
            Some(vec![]),
        )?;
        panic!("the process should have exited before publication committed");
    }
    let (tmp, store) = fixture()?;
    let status = Command::new(std::env::current_exe()?)
        .args(["--exact", "continuous_work::store::format_migration_tests::pending_publication_blocks_upgrade_across_process_restart"])
        .env(VAR, tmp.path())
        .status()?;
    assert_eq!(status.code(), Some(93));
    assert_eq!(parse_data(&bytes(&store)?)?.pending_publications.len(), 1);
    assert!(store.relocation_snapshot().is_err());
    assert_no_upgrade(&store)
}

#[test]
fn missing_input_operation_blocks_upgrade_before_publication() -> Result<()> {
    let (tmp, store) = fixture()?;
    let mut data = parse_data(&bytes(&store)?)?;
    let key = input_operation_key(&scope(), &source("other"), "initial-other")?;
    assert!(data.operations.remove(&key).is_some());
    let directory =
        kcoder_config::PrivateDirectory::open_existing(&tmp.path().join("continuous-work.v1"))?;
    directory.atomic_replace(OsStr::new("state.json"), &serde_json::to_vec(&data)?)?;
    assert_no_upgrade(&store)
}

#[test]
fn isolated_listing_can_observe_a_valid_v2_snapshot_without_writes() -> Result<()> {
    let (tmp, store) = fixture()?;
    save(&store)?;
    let original = bytes(&store)?;
    let path = tmp.path().join("continuous-work.v1/state.json");
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let after = reopened.list_for_scope_isolated(&scope())?;
    assert_eq!(after.readable.len(), 3);
    assert!(after.unreadable.is_empty());
    assert_eq!(fs::read(&path)?, original);
    Ok(())
}

#[test]
fn only_the_initial_team_upgrade_reads_all_committed_inputs() -> Result<()> {
    use super::super::namespace::COMMITTED_READS;
    let (tmp, store) = fixture()?;
    COMMITTED_READS.set(0);
    save(&store)?;
    assert_eq!(COMMITTED_READS.replace(0), 3);
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let saved = reopened.team_list(&root(), "root")?.remove(0);
    reopened.team_command(
        &root(),
        "root",
        "update",
        TeamCommand::Save {
            title: "edited".into(),
            nodes: saved.nodes.clone(),
            graph_id: Some(saved.graph_id.clone()),
            revision: Some(saved.graph_revision),
        },
    )?;
    reopened.team_begin_suggestion(&root(), "root", "propose", &saved.title, &saved.nodes)?;
    let (edited, _) = reopened.team_read(&root(), "root", &saved.graph_id)?;
    assert_eq!(edited.graph_revision, 2);
    assert_eq!(COMMITTED_READS.get(), 0);
    Ok(())
}

#[test]
fn incompatible_v2_source_blocks_new_team_saves_and_suggestions_without_rewriting() -> Result<()> {
    let (tmp, store) = fixture()?;
    save(&store)?;
    let graph = store.team_list(&root(), "root")?.remove(0);
    let mut data = parse_data(&bytes(&store)?)?;
    let other = work_key(&WorkIdentity {
        scope: scope(),
        work_id: "other".into(),
    })?;
    data.works.get_mut(&other).unwrap().record["future"] = json!(true);
    let directory =
        kcoder_config::PrivateDirectory::open_existing(&tmp.path().join("continuous-work.v1"))?;
    directory.atomic_replace(OsStr::new("state.json"), &serde_json::to_vec(&data)?)?;
    let before = bytes(&store)?;
    // Reading an already accepted operation is still safe.
    save(&store)?;
    let res = store.team_command(
        &root(),
        "root",
        "next-save",
        TeamCommand::Save {
            title: "second".into(),
            nodes: graph.nodes.clone(),
            graph_id: None,
            revision: None,
        },
    );
    let suggestion =
        store.team_begin_suggestion(&root(), "root", "suggest", &graph.title, &graph.nodes);
    assert!(
        res.is_err() && suggestion.is_err(),
        "new save: {res:?}, suggestion: {suggestion:?}"
    );
    assert_eq!(bytes(&store)?, before);
    check_draft(&store)?;
    Ok(())
}

fn unchanged_legacy_domains(before: &[u8], after: &[u8]) -> Result<()> {
    let before: Value = serde_json::from_slice(before)?;
    let mut after: Value = serde_json::from_slice(after)?;
    assert_eq!(before["version"], 1);
    assert_eq!(after["version"], 2);
    assert!(
        after
            .as_object_mut()
            .unwrap()
            .remove("team")
            .unwrap()
            .is_object()
    );
    after["version"] = json!(1);
    assert_eq!(before, after);
    Ok(())
}

fn check_draft(store: &ContinuousWorkStore) -> Result<()> {
    let graphs = store.team_list(&root(), "root")?;
    assert_eq!(graphs.len(), 1);
    let (graph, op) = store.team_read(&root(), "root", &graphs[0].graph_id)?;
    assert_eq!(graph, graphs[0]);
    assert_eq!(graph.graph_revision, 1);
    assert_eq!(graph.state, kcoder_types::team_work::TeamGraphState::Draft);
    assert!(graph.attempts.is_empty());
    assert_eq!(
        store.team_operation(&root(), "root", "team/plan/save", "save")?,
        Some(op)
    );
    assert!(store.active_claim(&scope(), "node")?.is_none());
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn killed_during_format_switch_yields_v1_or_one_complete_v2_draft() -> Result<()> {
    const VAR: &str = "KCODER_TEST_TEAM_FORMAT_INTERRUPT";
    if let Some(path) = std::env::var_os(VAR) {
        let profile = Path::new(&path);
        let store = ContinuousWorkStore::open_existing(profile)?.unwrap();
        let stage = fs::read_to_string(profile.join(".owned-migration-phase"))?;
        match stage.as_str() {
            "before" => {
                super::super::namespace::EXIT_BEFORE_REPLACE.set(true);
                save(&store)?;
                panic!("expected a process exit before publication")
            }
            "unconfirmed" => {
                // A failure after the rename must not be reported as a rejection.
                kcoder_config::PrivateDirectory::open_existing(
                    &profile.join("continuous-work.v1"),
                )?
                .inject_pre_sync_failure_once()?;
                let failure = save(&store).unwrap_err();
                assert_eq!(failure.to_string(), "CONTINUOUS_WORK_WRITE_UNCONFIRMED");
                std::process::exit(82)
            }
            "committed" => {
                save(&store)?;
                std::process::exit(83)
            }
            _ => panic!("unexpected crash stage"),
        }
    }
    for (stage, code) in [("before", 81), ("unconfirmed", 82), ("committed", 83)] {
        let (tmp, store) = fixture()?;
        fs::write(tmp.path().join(".owned-migration-phase"), stage)?;
        let before = bytes(&store)?;
        let status=Command::new(std::env::current_exe()?)
            .args(["--exact","continuous_work::store::format_migration_tests::killed_during_format_switch_yields_v1_or_one_complete_v2_draft","--nocapture"])
            .env(VAR,tmp.path()).status()?;
        assert_eq!(status.code(), Some(code), "{stage}");
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        if stage == "before" {
            assert_eq!(bytes(&reopened)?, before);
            assert!(reopened.team_list(&root(), "root")?.is_empty());
            assert!(
                reopened
                    .team_operation(&root(), "root", "team/plan/save", "save")?
                    .is_none()
            );
            save(&reopened)?;
        }
        check_draft(&reopened)?;
        let after = bytes(&reopened)?;
        unchanged_legacy_domains(&before, &after)?;
        save(&reopened)?;
        assert_eq!(bytes(&reopened)?, after);
    }
    Ok(())
}

#[test]
fn unknown_input_and_unrecognized_attempt_preserve_v1() -> Result<()> {
    for field in ["state", "extra", "attempt"] {
        let (tmp, store) = fixture()?;
        let mut data = parse_data(&bytes(&store)?)?;
        let other = WorkIdentity {
            scope: scope(),
            work_id: "other".into(),
        };
        if field == "attempt" {
            let stored = data.works.get_mut(&work_key(&other)?).unwrap();
            stored.bindings.get_mut("other").unwrap().attempt_id = "unrelated".into();
        } else {
            let input = input_key(&other, &source("other"), "initial-other")?;
            data.inputs.get_mut(&input).unwrap().receipt[field] = json!("future");
        }
        kcoder_config::PrivateDirectory::open_existing(&tmp.path().join("continuous-work.v1"))?
            .atomic_replace(OsStr::new("state.json"), &serde_json::to_vec(&data)?)?;
        if field == "extra" {
            // Unlike a future value of a known enum, an extra receipt field
            // is already rejected by the strict v1 envelope parser.
            let before = bytes(&store)?;
            assert!(ContinuousWorkStore::open_existing(tmp.path()).is_err());
            assert!(save(&store).is_err());
            assert_eq!(bytes(&store)?, before);
        } else {
            assert_no_upgrade(&store)?;
        }
    }
    Ok(())
}

#[test]
fn new_reader_and_first_team_write_preserve_original_v1_receipts() -> Result<()> {
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;
    // For historical compatibility runs, build tests/fixtures/continuous_work_v1_writer.rs
    // as an example in an isolated pre-team tree. The helper writes the fixture and
    // keeps its v1 handle open while this process upgrades the same profile.
    let mut legacy = None;
    let (tmp, store) = if let Some(program) = std::env::var_os("KCODER_TEST_T03_LEGACY_WRITER") {
        let tmp = kcoder_config::create_private_temp_dir("team-format-legacy")?;
        fs::write(tmp.path().join(".owned-legacy-probe"), "")?;
        let mut writer = Command::new(program)
            .arg(tmp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut out = BufReader::new(writer.stdout.take().unwrap());
        let mut ready = String::new();
        out.read_line(&mut ready)?;
        assert_eq!(ready.trim(), "v1-written");
        legacy = Some((writer, out));
        let store = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        (tmp, store)
    } else {
        fixture()?
    };
    let before = bytes(&store)?;
    let input = store
        .read_input(&scope(), "other", &source("other"), "initial-other")?
        .unwrap();
    assert_eq!(input.1, json!({"text":"original"}));
    assert!(store.team_list(&root(), "root")?.is_empty());
    assert_eq!(bytes(&store)?, before);
    if let Some((child, out)) = &mut legacy {
        let input = child.stdin.as_mut().unwrap();
        input.write_all(b"hold-writer\n")?;
        let mut line = String::new();
        out.read_line(&mut line)?;
        assert_eq!(line.trim(), "v1-locked");
        assert_eq!(
            save(&store).unwrap_err().to_string(),
            "CONTINUOUS_WORK_BUSY"
        );
        input.write_all(b"release\n")?;
        line.clear();
        out.read_line(&mut line)?;
        assert_eq!(line.trim(), "v1-released");
        assert_eq!(bytes(&store)?, before);
        eprintln!("historical writer: contended upgrade refused without changing the v1 snapshot");
    }
    save(&store)?;
    let after = bytes(&store)?;
    unchanged_legacy_domains(&before, &after)?;
    if let Some((mut child, mut out)) = legacy {
        child.stdin.take().unwrap().write_all(b"after-v2\n")?;
        let result = child.wait()?;
        assert!(result.success());
        let mut line = String::new();
        out.read_line(&mut line)?;
        assert_eq!(line.trim(), "v1-stale-and-reopened-refused");
        eprintln!(
            "historical writer: v1 write succeeded; stale handle and new open both refused v2"
        );
    }
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    check_draft(&reopened)?;
    assert_eq!(
        reopened.read_input(&scope(), "other", &source("other"), "initial-other")?,
        Some(input)
    );
    assert_eq!(bytes(&reopened)?, after);
    Ok(())
}

#[test]
fn team_profile_guard_neither_bootstraps_storage_nor_declassifies_a_migrated_profile() -> Result<()>
{
    let empty = kcoder_config::create_private_temp_dir("team-empty")?;
    ContinuousWorkStore::check_ordinary_profile(empty.path())?;
    assert!(std::fs::read_dir(empty.path())?.next().is_none());
    let (tmp, store) = fixture()?;
    let v1 = bytes(&store)?;
    ContinuousWorkStore::check_ordinary_profile(tmp.path())?;
    assert_eq!(bytes(&store)?, v1);
    save(&store)?;
    let v2 = bytes(&store)?;
    for _ in 0..2 {
        assert_eq!(
            ContinuousWorkStore::check_ordinary_profile(tmp.path())
                .unwrap_err()
                .to_string(),
            "team_profile_requires_authorized_host"
        );
        assert_eq!(bytes(&store)?, v2);
    }
    check_draft(&store)?;
    Ok(())
}
