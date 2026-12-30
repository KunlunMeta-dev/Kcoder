//! Copy to crates/kcoder_state/examples/before_team.rs in a pre-team Git archive.
//! This fixture uses only that archive's public v1 API and a caller-owned temporary profile.
use anyhow::{Context, Result, ensure};
use kcoder_config::{PrivateDirectory, PrivateLeaseMode};
use kcoder_state::continuous_work::{ContinuousWorkStore, WorkInputSource};
use kcoder_types::continuous_work::{WorkControlAction, WorkControlTarget, WorkScope};
use serde_json::json;
use std::{
    ffi::OsStr,
    io::{self, Write},
    path::PathBuf,
};
fn main() -> Result<()> {
    let root = PathBuf::from(std::env::args_os().nth(1).context("test profile")?);
    ensure!(
        root.join(".owned-legacy-probe").is_file(),
        "not an owned probe"
    );
    let actual = WorkScope {
        account_id: "owner".into(),
        target_id: "local".into(),
        workspace_id: "ws".into(),
    };
    let store = ContinuousWorkStore::open_or_create(&root)?;
    for name in ["root", "node", "other"] {
        let source = WorkInputSource {
            kind: "foreground".into(),
            instance_id: "local".into(),
            conversation_id: name.into(),
        };
        let work = serde_json::from_value(
            json!({"schemaVersion":1,"identity":{"scope":actual,"workId":name},
            "origin":{"kind":"foreground","initialAttempt":{"threadId":name,"turnId":"turn","attemptId":"first"}},
            "linkedThreadIds":[name],"phase":"pending","revision":{"revision":1,"requirementsRevision":1,
            "controlEpoch":0,"ownerEpoch":0,"acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}}),
        )?;
        store.admit(
            &actual,
            work,
            &source,
            &format!("initial-{name}"),
            json!({"text":"original"}),
            vec![],
        )?;
    }
    println!("v1-written");
    io::stdout().flush()?;
    let mut command = String::new();
    io::stdin().read_line(&mut command)?;
    ensure!(command.trim() == "hold-writer", "missing lease request");
    let namespace = root.join("continuous-work.v1");
    let header: serde_json::Value =
        serde_json::from_slice(&std::fs::read(namespace.join("owner.json"))?)?;
    let parent = match header["profileLock"].as_str() {
        Some(dir) => root.join(dir),
        None => namespace,
    };
    let directory = PrivateDirectory::open_existing(&parent)?;
    let leaf = OsStr::new("store.lock");
    let guard = directory
        .try_existing_portable_lock(
            leaf,
            &directory.portable_regular_identity(leaf)?,
            PrivateLeaseMode::Exclusive,
        )?
        .context("legacy writer did not acquire the original lock")?;
    println!("v1-locked");
    io::stdout().flush()?;
    command.clear();
    io::stdin().read_line(&mut command)?;
    ensure!(command.trim() == "release", "missing release signal");
    drop(guard);
    println!("v1-released");
    io::stdout().flush()?;
    command.clear();
    io::stdin().read_line(&mut command)?;
    ensure!(command.trim() == "after-v2", "missing commit signal");
    let failure = store
        .control(
            &actual,
            "other",
            1,
            "legacy-pause",
            WorkControlAction::Pause,
            WorkControlTarget::Work {},
        )
        .unwrap_err();
    ensure!(
        failure.to_string() == "CONTINUOUS_WORK_DATA_INVALID",
        "stale handle {failure:#}"
    );
    let failure = match ContinuousWorkStore::open_or_create(&root) {
        Ok(_) => anyhow::bail!("old writer reopened"),
        Err(e) => e,
    };
    ensure!(
        failure.to_string() == "CONTINUOUS_WORK_DATA_INVALID",
        "fresh handle {failure:#}"
    );
    println!("v1-stale-and-reopened-refused");
    Ok(())
}
