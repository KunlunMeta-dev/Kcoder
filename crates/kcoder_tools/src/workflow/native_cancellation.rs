//! Durable stop for an exact, inactive native execution.
use super::*;
use anyhow::{Result, ensure};
use kcoder_config::PrivateDirectory;
use sha2::{Digest, Sha256};
use std::{ffi::OsStr, io::ErrorKind};

const INTENT_FILE: &str = "native-cancel-intent.json";

pub struct WorkflowNativeCancellation<'a> {
    pub execution: &'a Path,
    pub observations: &'a Path,
    pub run_id: &'a str,
    pub thread_id: &'a str,
    pub workspace: &'a Path,
    pub definition_id: &'a str,
    pub version: u64,
    pub definition_sha256: &'a str,
    pub args: &'a Value,
    pub operation_id: &'a str,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelIntent {
    run_id: String,
    operation_id: String,
    stopped_at_ms: u64,
}

fn read(directory: &PrivateDirectory, name: &str, limit: u64) -> Result<Option<Vec<u8>>> {
    let file = match directory.open_single_link_regular_file(OsStr::new(name)) {
        Ok(file) => file,
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == ErrorKind::NotFound) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= limit,
        "WORKFLOW_NATIVE_CANCEL_ARTIFACT_INVALID"
    );
    Ok(Some(bytes))
}

fn intent(directory: &PrivateDirectory) -> Result<Option<CancelIntent>> {
    read(directory, INTENT_FILE, 4096)?
        .map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into))
        .transpose()
}

/// The caller holds the original execution lease. An unreadable marker is
/// also a reason to refuse continuation.
pub fn native_cancellation_pending(execution: &Path) -> Result<bool> {
    Ok(intent(&PrivateDirectory::open_existing(execution)?)?.is_some())
}

/// Seal an explicitly authorized stop before updating the old run. The
/// approval callback must reserve the same durable control receipt; it can
/// decline without changing the run. Neither lease may be created here.
pub fn cancel_stopped_native_workflow(
    input: WorkflowNativeCancellation<'_>,
    reserve_control: impl FnOnce() -> Result<bool>,
) -> Result<bool> {
    let directory = PrivateDirectory::open_existing(input.execution)?;
    let identity = directory.directory_identity()?;
    let Some(_lease) = try_acquire_existing_resume_lease(input.execution)? else {
        return Ok(false);
    };
    ensure!(
        PrivateDirectory::open_existing(input.execution)?.directory_identity()? == identity,
        "WORKFLOW_NATIVE_CANCEL_IDENTITY_MISMATCH"
    );
    crate::workflow_runs::cancel_idle_attempt(input.observations, input.run_id, |snapshot| {
        ensure!(
            snapshot.thread_id == input.thread_id
                && Path::new(&snapshot.workspace) == input.workspace
                && snapshot.definition_id.as_deref() == Some(input.definition_id)
                && snapshot.version == Some(input.version),
            "WORKFLOW_NATIVE_CANCEL_IDENTITY_MISMATCH"
        );
        let mut raw: Value = serde_json::from_slice(
            &read(&directory, "state.json", 256 * 1024)?
                .ok_or_else(|| anyhow::anyhow!("WORKFLOW_NATIVE_CANCEL_STATE_MISSING"))?,
        )?;
        let state: WorkflowRunState = serde_json::from_value(raw.clone())?;
        ensure!(
            state.run_id == input.run_id
                && state.native_definition
                && state.definition_sha256.as_deref() == Some(input.definition_sha256)
                && state.resume_count == snapshot.resume_count as usize
                && state.native_resume_preparing.is_none(),
            "WORKFLOW_NATIVE_CANCEL_IDENTITY_MISMATCH"
        );
        let Some(definition) = read(&directory, "definition.json", 128 * 1024)? else {
            return Ok(None);
        };
        let Some(args) = read(&directory, "args.json", 256 * 1024)? else {
            return Ok(None);
        };
        ensure!(
            format!("{:x}", Sha256::digest(definition)) == input.definition_sha256
                && serde_json::from_slice::<Value>(&args)? == *input.args,
            "WORKFLOW_NATIVE_CANCEL_IDENTITY_MISMATCH"
        );
        let prior = intent(&directory)?;
        if let Some(prior) = &prior
            && (prior.run_id != input.run_id || prior.operation_id != input.operation_id)
        {
            return Ok(None);
        }
        let can_stop = matches!(state.status.as_str(), "running" | "interrupted")
            || (state.status == "cancelled" && prior.is_some());
        if !can_stop {
            return Ok(None);
        }
        // A worker may have persisted its result before losing its final
        // observation. Do not overwrite or reclassify that outcome.
        if read(&directory, "output.json", 256 * 1024)?.is_some()
            || (snapshot.status == "cancelled" && prior.is_none())
        {
            return Ok(None);
        }
        if !reserve_control()? {
            return Ok(None);
        }
        let stopped_at_ms = if let Some(prior) = prior {
            prior.stopped_at_ms
        } else {
            let stopped_at_ms = now_millis();
            directory.atomic_replace(
                OsStr::new(INTENT_FILE),
                &serde_json::to_vec(&CancelIntent {
                    run_id: input.run_id.to_owned(),
                    operation_id: input.operation_id.to_owned(),
                    stopped_at_ms,
                })?,
            )?;
            stopped_at_ms
        };
        if state.status != "cancelled" {
            raw["status"] = json!("cancelled");
            raw["updated_at_ms"] = json!(stopped_at_ms);
            raw["active_phase"] = Value::Null;
            raw["error"] = json!("cancelled by user");
            directory.atomic_replace(OsStr::new("state.json"), &serde_json::to_vec(&raw)?)?;
        }
        Ok(Some(stopped_at_ms))
    })
}

#[cfg(all(test, any(target_os = "linux", windows)))]
#[tokio::test]
async fn inactive_cancel_requires_both_original_leases_and_is_idempotent() -> Result<()> {
    use crate::workflow_runs::RunObservation;
    use kcoder_types::workflow_runs::WorkflowRunSnapshot;

    let temp = tempfile::tempdir()?;
    let run_id = "workflow-cancel-fixture";
    let execution = temp.path().join("execution").join(run_id);
    let observations = temp.path().join("observations");
    let args = json!({"value":7});
    let store = WorkflowRunStore::create(
        execution.clone(),
        run_id.into(),
        "Fixture".into(),
        "definition:fixture@1".into(),
        "return input;",
        &args,
        WorkflowRunLimits::default(),
    )?;
    let definition = br#"{"id":"fixture","savedVersion":1}"#;
    let definition_sha256 = format!("{:x}", Sha256::digest(definition));
    atomic_write_file(&execution.join("definition.json"), definition)?;
    {
        let mut state = store.state.lock().unwrap();
        state.native_definition = true;
        state.definition_sha256 = Some(definition_sha256.clone());
    }
    store.persist_state()?;
    let journal = fs::read(execution.join("journal.jsonl"))?;
    let native_lease = acquire_initial_resume_lease(&execution).await?;
    let now = now_millis();
    let observation = RunObservation::start(
        observations.clone(),
        WorkflowRunSnapshot {
            revision: 0,
            run_id: run_id.into(),
            definition_id: Some("fixture".into()),
            version: Some(1),
            thread_id: "thread-fixture".into(),
            workspace: temp.path().to_str().unwrap().into(),
            status: "running".into(),
            error: None,
            started_at_ms: now,
            updated_at_ms: now,
            resume_count: 0,
            interaction_modified: false,
            node_states: Vec::new(),
        },
    )?;
    let input = |operation_id| WorkflowNativeCancellation {
        execution: &execution,
        observations: &observations,
        run_id,
        thread_id: "thread-fixture",
        workspace: temp.path(),
        definition_id: "fixture",
        version: 1,
        definition_sha256: &definition_sha256,
        args: &args,
        operation_id,
    };
    let unexpected = || panic!("an unproved stop cannot reserve the cancellation");
    assert!(!cancel_stopped_native_workflow(
        input("cancel-fixture"),
        unexpected
    )?);
    drop(native_lease);
    assert!(!cancel_stopped_native_workflow(
        input("cancel-fixture"),
        unexpected
    )?);
    drop(observation);
    assert_eq!(
        crate::workflow_runs::read(observations.clone(), run_id)?.status,
        "interrupted"
    );
    assert!(!cancel_stopped_native_workflow(
        input("cancel-fixture"),
        || Ok(false)
    )?);
    assert!(!native_cancellation_pending(&execution)?);
    assert!(cancel_stopped_native_workflow(
        input("cancel-fixture"),
        || Ok(true)
    )?);
    let stopped = crate::workflow_runs::read(observations.clone(), run_id)?;
    assert_eq!(stopped.status, "cancelled");
    assert!(native_cancellation_pending(&execution)?);
    assert!(!cancel_stopped_native_workflow(
        input("different-command"),
        unexpected
    )?);
    assert!(cancel_stopped_native_workflow(
        input("cancel-fixture"),
        || Ok(true)
    )?);
    let replayed = crate::workflow_runs::read(observations, run_id)?;
    assert_eq!(replayed.revision, stopped.revision);
    assert_eq!(fs::read(execution.join("journal.jsonl"))?, journal);
    assert_eq!(fs::read(execution.join("definition.json"))?, definition);
    Ok(())
}
