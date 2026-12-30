//! Same-module regressions for the draft continuous-work mutation dispatch.
use super::*;
use std::path::{Path, PathBuf};

fn owned_directory(root: &Path, name: &str) -> PathBuf {
    let path = root.join(name);
    std::fs::create_dir_all(&path).unwrap();
    path
}

fn owned_host() -> (tempfile::TempDir, HostWorkScope, ContinuousWorkStore) {
    let owned = tempfile::Builder::new()
        .prefix("kcoder-continuous-work-mutation-")
        .tempdir()
        .unwrap();
    let root = owned.path().canonicalize().unwrap();
    let profile = owned_directory(&root, "config");
    let workspace = owned_directory(&root, "work");
    let host = HostWorkScope::capture(&profile, &workspace, None).unwrap();
    let store = ContinuousWorkStore::open_or_create(host.profile_path()).unwrap();
    (owned, host, store)
}

fn submit_params() -> ContinuousWorkInputSubmitParams {
    serde_json::from_value(json!({"threadId":"thread-1","workId":"work-1",
        "inputId":"input-1","requestId":"request-1","expectedRevision":1,
        "text":"New requirement"}))
    .unwrap()
}

fn control_params() -> ContinuousWorkControlParams {
    serde_json::from_value(json!({"threadId":"thread-1","workId":"work-1",
        "requestId":"req-1","expectedRevision":1,"action":"pause",
        "target":{"kind":"work"}}))
    .unwrap()
}

#[test]
fn control_params_reject_action_target_mismatch_and_zero_revision() {
    let pause = json!({"threadId":"thread-1","workId":"work-1","requestId":"req-1",
        "expectedRevision":4,"action":"pause","target":{"kind":"work"}});
    assert!(parse(method::CONTROL, &pause).is_ok());
    let mut mismatched = pause.clone();
    mismatched["action"] = json!("cancel_run");
    assert!(parse(method::CONTROL, &mismatched).is_err());
    let mut zero = pause.clone();
    zero["expectedRevision"] = json!(0);
    assert!(parse(method::CONTROL, &zero).is_err());
    let mut submit = serde_json::to_value(submit_params()).unwrap();
    submit["expectedRevision"] = json!(0);
    assert!(parse(method::INPUT_SUBMIT, &submit).is_err());
}

#[test]
fn submitting_to_an_unknown_work_reports_not_found_and_writes_nothing() {
    let (_owned, host, store) = owned_host();
    let error = persist_submit(&host, &store, true, submit_params()).unwrap_err();
    assert_eq!(error_message(&error), "CONTINUOUS_WORK_NOT_FOUND");
    assert!(store.read_work(host.scope(), "work-1").unwrap().is_none());
    let source = input_source(&host, "thread-1");
    assert!(
        store
            .read_input(host.scope(), "work-1", &source, "input-1")
            .unwrap()
            .is_none()
    );
    assert!(store.list_inputs(host.scope(), "work-1", None).is_err());
    let error = persist_control(&host, &store, false, control_params()).unwrap_err();
    assert_eq!(error_message(&error), "CONTINUOUS_WORK_NOT_FOUND");
}

#[test]
fn mutation_methods_stay_unavailable_without_the_read_capability() {
    // A client that negotiated neither read nor mutation keeps its own queue.
    assert!(!negotiate(false, Some(&true)));
    assert!(!negotiate(true, None));
    assert!(!negotiate(true, Some(&false)));
    // Nothing consumes a persisted input or applies a control yet, so the one
    // advertisement switch stays off even for a fully negotiated client.
    assert!(!continuous_work_mutation_dispatch_ready());
    assert!(!negotiate(true, Some(&true)));
    for method in [method::INPUT_SUBMIT, method::INPUT_READ, method::CONTROL] {
        assert!(!allowed(false, false, method), "{method}");
    }
    assert!(!allowed(false, false, method::LIST));
}

fn admitted(host: &HostWorkScope, store: &ContinuousWorkStore) -> Result<()> {
    let work: WorkRecord = serde_json::from_value(json!({
        "schemaVersion":1,"identity":{"scope":host.scope(),"workId":"work-1"},
        "origin":{"kind":"foreground","initialAttempt":{"threadId":"thread-1","turnId":"turn-1","attemptId":"attempt-1"}},
        "linkedThreadIds":["thread-1"],"phase":"pending",
        "revision":{"revision":1,"requirementsRevision":1,"controlEpoch":0,"ownerEpoch":0,
            "acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}
    }))?;
    let initial = work.origin.initial_attempt.clone();
    let source = input_source(host, "thread-1");
    store.admit(
        host.scope(),
        work,
        &source,
        "initial",
        json!({"text":"first"}),
        vec![],
    )?;
    use kcoder_state::continuous_work::{AppliedInputReference, ClaimSettlement, ClaimTrigger};
    store.claim(
        host.scope(),
        "work-1",
        1,
        0,
        "initial-claim",
        "thread-1",
        ClaimTrigger::Input,
    )?;
    store.mark_input_applied(
        host.scope(),
        "work-1",
        &source,
        "initial",
        "initial-claim",
        1,
        0,
        AppliedInputReference {
            attempt: initial,
            history_uuid: "initial-history".into(),
        },
    )?;
    store.release_claim(
        host.scope(),
        "work-1",
        "initial-claim",
        1,
        ClaimSettlement::Completed,
    )?;
    Ok(())
}

#[test]
fn idle_accepted_then_busy_queued_survives_restart() -> Result<()> {
    let (_owned, host, store) = owned_host();
    admitted(&host, &store)?;
    let mut first = submit_params();
    first.expected_revision = store
        .read_work(host.scope(), "work-1")?
        .unwrap()
        .revision
        .revision;
    persist_submit(&host, &store, false, first.clone())?;
    drop(store);
    let store = ContinuousWorkStore::open_existing(host.profile_path())?.unwrap();
    let mut second = first.clone();
    second.request_id = "request-2".into();
    second.input_id = "input-2".into();
    second.text = Some("another requirement".into());
    second.expected_revision = store
        .read_work(host.scope(), "work-1")?
        .unwrap()
        .revision
        .revision;
    persist_submit(&host, &store, true, second)?;
    persist_submit(&host, &store, true, first)?;
    let page = store.list_pending_inputs(host.scope(), "work-1", None)?;
    assert_eq!(page.inputs.len(), 2);
    for (i, input) in page.inputs.iter().enumerate() {
        assert_eq!(input.receipt.sequence, 2 + i as u64);
        assert_eq!(
            input.receipt.state,
            kcoder_types::continuous_work::WorkInputState::Queued
        );
    }
    Ok(())
}

#[test]
fn resume_restores_dispatch_after_idle_pause() -> Result<()> {
    let (_owned, host, store) = owned_host();
    admitted(&host, &store)?;
    let mut pause = control_params();
    pause.expected_revision = store
        .read_work(host.scope(), "work-1")?
        .unwrap()
        .revision
        .revision;
    let paused = persist_control(&host, &store, false, pause)?;
    assert_eq!(paused.state, WorkControlState::Settled);
    let resume = serde_json::from_value(json!({"threadId":"thread-1","workId":"work-1",
        "requestId":"req-2","expectedRevision":paused.revision,"action":"resume",
        "target":{"kind":"work"}}))?;
    let resumed = persist_control(&host, &store, false, resume)?;
    assert_eq!(resumed.state, WorkControlState::Settled);
    assert_eq!(
        store.read_work(host.scope(), "work-1")?.unwrap().phase,
        kcoder_types::continuous_work::WorkPhase::Pending
    );
    Ok(())
}

#[test]
fn lost_stop_ack_stays_unsettled() -> Result<()> {
    let (_owned, host, store) = owned_host();
    admitted(&host, &store)?;
    let mut stop = control_params();
    stop.action = kcoder_app_protocol::continuous_work::ContinuousWorkControlAction::Stop;
    stop.expected_revision = store
        .read_work(host.scope(), "work-1")?
        .unwrap()
        .revision
        .revision;
    let first = persist_control(&host, &store, true, stop.clone())?;
    drop(store);
    let store = ContinuousWorkStore::open_existing(host.profile_path())?.unwrap();
    let replay = persist_control(&host, &store, true, stop)?;
    assert_eq!(replay, first);
    assert_eq!(replay.state, WorkControlState::Accepted);
    assert_ne!(
        store.read_work(host.scope(), "work-1")?.unwrap().phase,
        kcoder_types::continuous_work::WorkPhase::Stopped
    );
    Ok(())
}

#[test]
fn only_the_original_idle_text_owner_can_be_released_after_a_crash() -> Result<()> {
    use crate::text_lease::{Recovery, TextLease, release_abandoned};
    use kcoder_state::continuous_work::{ClaimOutcome, ClaimTrigger};
    let (_owned, host, store) = owned_host();
    admitted(&host, &store)?;
    let revision = || -> Result<u64> {
        Ok(store
            .read_work(host.scope(), "work-1")?
            .unwrap()
            .revision
            .revision)
    };
    let mut first = submit_params();
    first.expected_revision = revision()?;
    persist_submit(&host, &store, false, first)?;
    let hold = TextLease::acquire(&host, "work-1", "thread-1", true)?.unwrap();
    let claim = |id: &str| -> Result<_> {
        let ClaimOutcome::Acquired(owner) = store.claim(
            host.scope(),
            "work-1",
            revision()?,
            0,
            id,
            "thread-1",
            ClaimTrigger::Input,
        )?
        else {
            panic!("expected a new claim")
        };
        Ok(owner)
    };
    let owner = claim(&hold.claim_id("auto-1"))?;
    let current = || store.active_claim(host.scope(), "work-1");
    let release = |owner| release_abandoned(&host, &store, "work-1", "thread-1", owner);
    let initial = revision()?;
    assert_eq!(release(&owner)?, Recovery::Busy);
    assert!(TextLease::acquire(&host, "work-1", "thread-1", true)?.is_none());
    assert_eq!(revision()?, initial);
    drop(hold);
    let mut stale = owner.clone();
    stale.owner_epoch += 1;
    assert_eq!(release(&stale)?, Recovery::Unchanged);
    assert_eq!(
        release_abandoned(&host, &store, "work-1", "thread-2", &owner)?,
        Recovery::Unchanged
    );
    assert_eq!(current()?.as_ref(), Some(&owner));
    assert_eq!(release(&owner)?, Recovery::Released);
    assert!(current()?.is_none());
    assert_eq!(release(&owner)?, Recovery::Unchanged);
    assert_eq!(revision()?, initial + 1);
    assert_eq!(
        store
            .list_pending_inputs(host.scope(), "work-1", None)?
            .inputs[0]
            .receipt
            .state,
        WorkInputState::Queued
    );
    let legacy = claim("auto-legacy")?;
    assert_eq!(release(&owner)?, Recovery::Unchanged);
    assert_eq!(release(&legacy)?, Recovery::Unchanged);
    assert_eq!(current()?, Some(legacy));
    Ok(())
}

#[cfg(unix)]
#[test]
fn replacing_a_text_lock_never_frees_the_claim_it_protected() -> Result<()> {
    use crate::text_lease::{Recovery, TextLease, release_abandoned};
    use kcoder_state::continuous_work::{ClaimOutcome, ClaimTrigger};
    let (_owned, host, store) = owned_host();
    admitted(&host, &store)?;
    let lease = TextLease::acquire(&host, "work-1", "thread-1", true)?.unwrap();
    let revision = store
        .read_work(host.scope(), "work-1")?
        .unwrap()
        .revision
        .revision;
    let ClaimOutcome::Acquired(owner) = store.claim(
        host.scope(),
        "work-1",
        revision,
        0,
        &lease.claim_id("auto-2"),
        "thread-1",
        ClaimTrigger::Input,
    )?
    else {
        panic!("new claim expected")
    };
    let path = std::fs::read_dir(host.profile_path())?
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".work-text-")
        })
        .unwrap();
    std::fs::rename(&path, path.with_extension("old"))?;
    assert!(TextLease::acquire(&host, "work-1", "thread-1", true)?.is_some());
    assert_eq!(
        release_abandoned(&host, &store, "work-1", "thread-1", &owner)?,
        Recovery::Unchanged
    );
    assert_eq!(store.active_claim(host.scope(), "work-1")?, Some(owner));
    drop(lease);
    Ok(())
}

#[test]
fn transient_resource_wait_has_a_bounded_recheck_budget() {
    let mut wait = IdleRecheck::default();
    let delays: Vec<_> = (0..7)
        .filter_map(|_| wait.next_delay(IdleObservation::Busy))
        .map(|d| d.as_millis())
        .collect();
    assert_eq!(delays, [250, 500, 1000, 2000, 4000]);
    assert_eq!(wait.next_delay(IdleObservation::Idle), None);
    assert_eq!(
        wait.next_delay(IdleObservation::Busy).unwrap().as_millis(),
        250
    );
    assert_eq!(wait.next_delay(IdleObservation::Queued), None);
}
