//! Resume authorizes completion only after reopening the original durable scope.
use kcoder_state::continuous_work::{
    AppliedInputReference, ClaimSettlement, ClaimTrigger, ContinuousWorkStore, WorkInputSource,
};
use kcoder_types::continuous_work::*;
use serde_json::json;

#[test]
fn continuous_work_restarted_resume_cannot_borrow_a_new_stop() -> anyhow::Result<()> {
    let root = kcoder_config::create_private_temp_dir("work-resume-restart")?;
    let scope = WorkScope {
        account_id: "owned".into(),
        target_id: "target".into(),
        workspace_id: "workspace".into(),
    };
    let source = WorkInputSource {
        kind: "foreground".into(),
        instance_id: "target".into(),
        conversation_id: "t".into(),
    };
    let work: WorkRecord = serde_json::from_value(json!({
        "schemaVersion":1,"identity":{"scope":scope,"workId":"w"},
        "origin":{"kind":"foreground","initialAttempt":{"threadId":"t","turnId":"turn","attemptId":"attempt"}},
        "linkedThreadIds":["t"],"phase":"pending","revision":{"revision":1,"requirementsRevision":1,
        "controlEpoch":0,"ownerEpoch":0,"acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}
    }))?;
    let original = work.origin.initial_attempt.clone();
    let store = ContinuousWorkStore::open_or_create(root.path())?;
    store.admit(
        &scope,
        work,
        &source,
        "init",
        json!({"text":"task"}),
        vec![],
    )?;
    store.claim(&scope, "w", 1, 0, "claim", "t", ClaimTrigger::Input)?;
    store.mark_input_applied(
        &scope,
        "w",
        &source,
        "init",
        "claim",
        1,
        0,
        AppliedInputReference {
            attempt: original,
            history_uuid: "history".into(),
        },
    )?;
    store.release_claim(&scope, "w", "claim", 1, ClaimSettlement::Completed)?;
    for (id, action) in [
        ("pause", WorkControlAction::Pause),
        ("resume", WorkControlAction::Resume),
    ] {
        let work = store.read_work(&scope, "w")?.unwrap();
        let receipt = store.control(
            &scope,
            "w",
            work.revision.revision,
            id,
            action,
            WorkControlTarget::Work {},
        )?;
        store.settle_control(
            &scope,
            "w",
            id,
            receipt.control_epoch,
            WorkControlState::Settled,
        )?;
    }
    drop(store);
    let store = ContinuousWorkStore::open_existing(root.path())?.unwrap();
    let work = store.read_work(&scope, "w")?.unwrap();
    let basis = ResultBasis {
        requirements_revision: 1,
        owner_epoch: 1,
        control_epoch: 2,
        applied_input_sequence: 1,
    };
    let result = WorkResult {
        result_id: "r".into(),
        basis: basis.clone(),
        artifact_refs: vec![],
        evidence_refs: vec!["evidence".into()],
        required_delivery_ids: vec![],
    };
    let recorded = store.record_result(&scope, "w", work.revision.revision, result)?;
    let done = store.complete_work(&scope, "w", recorded.revision.revision, basis)?;
    assert_eq!(done.phase, WorkPhase::Completed);
    assert!(
        store
            .control(
                &scope,
                "w",
                done.revision.revision,
                "stop",
                WorkControlAction::Stop,
                WorkControlTarget::Work {}
            )
            .is_err()
    );
    Ok(())
}
