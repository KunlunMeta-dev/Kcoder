//! Register a project or member requirement in an explicitly created,
//! empty thread. This operation never starts a provider, goal or tool.
use super::*;
use kcoder_cli_storage::private_files::hex_sha256;
use kcoder_state::continuous_work::{
    NativeInitialWorkAdmission, NativeInitialWorkRequest, WorkInputSource,
};
use kcoder_types::{Message, TurnAttemptIdentity, team_work::valid_title};

pub(super) async fn create_work(
    workspace: &QueryEngine,
    threads: &ThreadManager,
    state: &ConnectionState,
    params: Value,
) -> Result<wire::TeamRoot> {
    let q: wire::TeamCreateWork =
        serde_json::from_value(params).map_err(|_| anyhow::anyhow!("team_work_invalid"))?;
    ensure!(
        valid_id(&q.request_id)
            && valid_id(&q.thread_id)
            && valid_id(&q.work_id)
            && q.work_id == format!("team-{}", q.request_id)
            && valid_title(&q.title)
            && q.title.trim() == q.title,
        "team_work_invalid"
    );
    check_legacy_slot(workspace, Some(&q.request_id), state.request_origin)?;
    let owner = continuous_work_admission::resident_target(
        threads,
        &q.thread_id,
        &state.source_management_owner,
        &state.input_ended,
    )
    .context("team_source_closed")?;
    // A thread/start response can race the last background observation of
    // the new session. Wait only before any publication and recheck below.
    let _gate = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        owner.activity_gate.lock(),
    )
    .await
    .context("thread_busy")?;
    verify_owner(&owner, &q.thread_id).context("project_owner")?;
    // Only the exact creation receipt can introduce a task. An arbitrary
    // empty conversation is not a reservation for this project.
    let created =
        thread_creations::query(workspace, &q.request_id).context("project_creation_receipt")?;
    ensure!(
        created["receipt"]["status"] == "ready"
            && created["receipt"]["threadId"] == q.thread_id
            && created["receipt"]["thread"]["id"] == q.thread_id,
        "team_work_invalid"
    );
    let engine = &owner.engine;
    ensure!(
        pilot(engine)
            && pilot(workspace)
            && engine.settings_persistence_path() == workspace.settings_persistence_path()
            && engine.state.cwd() == workspace.state.cwd()
            && engine.state.history_path().is_some()
            && !engine.native_input_requires_source_admission(),
        "team_work_invalid"
    );
    let settings = engine
        .settings_persistence_path()
        .context("missing_profile")?;
    let profile = settings.parent().context("missing_profile")?;
    let principal = std::env::var("KCODER_ACCOUNT_PRINCIPAL_ID")
        .map(Some)
        .or_else(|e| match e {
            std::env::VarError::NotPresent => Ok(None),
            other => Err(other),
        })?;
    let scope = HostWorkScope::capture(profile, &engine.state.cwd(), principal.as_deref())
        .context("project_capture")?;
    scope.verify().context("project_scope")?;
    let store = Store::open_or_create(profile).context("project_store")?;
    let root = WorkIdentity {
        scope: scope.scope().clone(),
        work_id: q.work_id.clone(),
    };
    let result = wire::TeamRoot {
        thread_id: q.thread_id.clone(),
        work_id: q.work_id.clone(),
    };
    let attempt = TurnAttemptIdentity {
        thread_id: q.thread_id.clone(),
        turn_id: format!("project-{}", q.request_id),
        attempt_id: format!("plan-{}", q.request_id),
    };
    let fingerprint = hex_sha256(&serde_json::to_vec(&("team/work/create", &q))?);
    let previous = turn_attempts::records(engine, &q.thread_id).context("project_records")?;
    // A reply can be lost after publication. A repeated request observes the
    // original completed attempt only, never a different thread or payload.
    if let Some(saved) = store
        .read_work(&root.scope, &q.work_id)
        .context("project_read")?
    {
        ensure!(
            saved.origin.initial_attempt == attempt
                && saved.identity == root
                && saved.revision.applied_input_sequence >= 1
                && previous.iter().any(|row| row.identity == attempt
                    && row.request_fingerprint.as_ref() == Some(&fingerprint)
                    && row.status.as_str() == "completed"
                    && row.completion.is_some()),
            "team_work_occupied"
        );
        scope.verify().context("project_scope")?;
        verify_owner(&owner, &q.thread_id).context("project_owner")?;
        return Ok(result);
    }
    ensure!(
        previous.is_empty()
            && engine.state.messages().is_empty()
            && engine.state.goal().is_none()
            && engine.client_turn_count() == 0
            && store
                .list_for_thread(scope.scope(), &q.thread_id)
                .context("project_list")?
                .is_empty(),
        "team_work_occupied"
    );
    if let Some(path) = engine.state.history_path()
        && path.try_exists()?
    {
        ensure!(
            kcoder_state::load_transcript_history(&path)
                .context("project_history")?
                .is_empty(),
            "team_work_occupied"
        );
    }
    let input = Message::user_text(q.title.clone());
    let digest = hex_sha256(&serde_json::to_vec(&[&input])?);
    let history = engine.state.history_attempt_scope(attempt.clone())?;
    turn_attempts::begin(engine, &attempt, false, None, digest, fingerprint)
        .context("project_begin")?;
    let outcome: Result<()> = history
        .run(async {
            let state = &engine.state;
            let lifecycle = state.inspection_lifecycle_identity();
            let kcoder_state::UserInputStart::Accepted(pending) =
                state.try_begin_user_input(&lifecycle, input.clone())
            else {
                bail!("team_initial_input_unavailable")
            };
            let committed = pending
                .wait_with_witness()
                .await
                .context("project_persist")?;
            verify_owner(&owner, &q.thread_id)?;
            scope.verify().context("project_scope")?;
            ensure!(
                committed.attempt() == Some(&attempt)
                    && committed.matches_original(&input)
                    && committed.outcome() == kcoder_state::UserInputCommit::Durable
                    && committed.try_is_current()?,
                "team_initial_input_unconfirmed"
            );
            let source = WorkInputSource {
                kind: "team_project".into(),
                instance_id: root.scope.target_id.clone(),
                conversation_id: q.thread_id.clone(),
            };
            let work = activation::initial_work(&root, &q.work_id, Some(q.title), &attempt);
            let NativeInitialWorkAdmission::Accepted(witness) =
                store.admit_initial_from_native(NativeInitialWorkRequest {
                    state,
                    scope: scope.scope(),
                    work,
                    source: &source,
                    request_id: committed.uuid(),
                    committed: committed.clone(),
                    original_accepted: &input,
                    accepted_deliveries: vec![],
                    capacity: &owner.capacity,
                })
            else {
                bail!("team_publication_unconfirmed")
            };
            let receipt = witness.observer();
            (owner.retain)(witness)?;
            store
                .record_native_initial_applied(state, scope.scope(), &source, &receipt)
                .context("project_applied")?;
            state.flush_history().await?;
            verify_owner(&owner, &q.thread_id)?;
            scope.verify()
        })
        .await;
    turn_attempts::finish(
        engine,
        &attempt,
        if outcome.is_ok() {
            "completed"
        } else {
            "failed"
        },
        outcome.is_err().then_some("team_work_unconfirmed"),
        None,
        &turn_attempts::PartialOutput::default(),
    )
    .context("project_finish")?;
    outcome?;
    Ok(result)
}
