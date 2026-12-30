//! Activate an explicitly selected, empty, persistent pilot thread. The
//! caller holds its activity gate through acceptance and terminal observation.
use super::*;
use kcoder_cli_storage::private_files::hex_sha256;
use kcoder_state::continuous_work::{
    AppliedInputReference, NativeInitialWorkAdmission, NativeInitialWorkRequest, WorkInputSource,
};
use kcoder_types::{
    Message, TurnAttemptIdentity,
    continuous_work::{
        CONTINUOUS_WORK_SCHEMA_V1, WorkOrigin, WorkPhase, WorkPresentation, WorkRecord,
        WorkRevision,
    },
};

pub(super) fn fresh(
    host: &Host,
    owner: &continuous_work_mutation::ResidentTarget,
    node: &wire::TeamNode,
) -> Result<()> {
    let thread = &node.source_thread_id;
    verify_owner(owner, thread)?;
    let engine = &owner.engine;
    ensure!(
        pilot(engine)
            && std::env::var_os("KCODER_TEAM_PREPARE").is_some_and(|v| v == "1")
            && engine.state.cwd() == host.engine.state.cwd()
            && engine.settings_persistence_path() == host.engine.settings_persistence_path()
            && engine.state.messages().is_empty()
            && engine.state.goal().is_none()
            && engine.client_turn_count() == 0
            && engine.state.history_path().is_some()
            && turn_attempts::records(engine, thread)?.is_empty()
            && host
                .store
                .list_for_thread(&host.root.scope, thread)?
                .is_empty()
            && host
                .store
                .read_work(&host.root.scope, &node.work_id)?
                .is_none(),
        "preparation_target_occupied"
    );
    if let Some(path) = engine.state.history_path()
        && path.try_exists()?
    {
        ensure!(
            kcoder_state::load_transcript_history(&path)?.is_empty(),
            "preparation_target_occupied"
        );
    }
    host.scope.verify()
}

fn admitted_work(host: &Host, node: &wire::TeamNode, attempt: &TurnAttemptIdentity) -> WorkRecord {
    initial_work(&host.root, &node.work_id, node.title.clone(), attempt)
}

pub(super) fn initial_work(
    root: &WorkIdentity,
    work_id: &str,
    title: Option<String>,
    attempt: &TurnAttemptIdentity,
) -> WorkRecord {
    WorkRecord {
        schema_version: CONTINUOUS_WORK_SCHEMA_V1,
        identity: WorkIdentity {
            scope: root.scope.clone(),
            work_id: work_id.into(),
        },
        origin: WorkOrigin {
            kind: WorkOriginKind::Foreground,
            initial_attempt: attempt.clone(),
            schedule: None,
            native_source: None,
        },
        linked_thread_ids: vec![attempt.thread_id.clone()],
        phase: WorkPhase::Pending,
        revision: WorkRevision {
            revision: 1,
            requirements_revision: 1,
            control_epoch: 0,
            owner_epoch: 0,
            accepted_input_sequence: 1,
            required_input_sequence: 1,
            applied_input_sequence: 0,
            usage: Default::default(),
        },
        native_refs: vec![],
        presentation: Some(WorkPresentation {
            title,
            objective_summary: None,
            created_at_ms: Some(kcoder_app_events::now_millis()),
            updated_at_ms: None,
        }),
        waiting: None,
        result: None,
        extensions: Default::default(),
    }
}

/// Resolve the publication via both the workspace catalogue and the live
/// owner. A recreated directory, replaced thread or stale in-memory input
/// cannot substitute for the exact accepted row on the original target.
fn verify_publication(
    host: &Host,
    owner: &continuous_work_mutation::ResidentTarget,
    work: &WorkRecord,
    input: &kcoder_state::CommittedUserInput,
    original: &Message,
) -> Result<()> {
    let thread = &work.origin.initial_attempt.thread_id;
    host.scope.verify()?;
    verify_owner(owner, thread)?;
    let path = thread_history_path(&host.engine, thread)?;
    ensure!(
        owner.engine.state.history_path().as_ref() == Some(&path)
            && owner.engine.state.cwd() == host.engine.state.cwd()
            && owner.engine.settings_persistence_path() == host.engine.settings_persistence_path(),
        "team_published_target_changed"
    );
    let rows = kcoder_state::load_transcript_history(&path)?;
    ensure!(
        rows.len() == 1
            && rows[0].session_id == *thread
            && rows[0].history_attempt.as_ref() == Some(&work.origin.initial_attempt)
            && rows[0].uuid.as_deref() == Some(input.uuid())
            && rows[0].message == *original
            && input.try_is_current()?,
        "team_published_input_changed"
    );
    let bound = host
        .store
        .read_work(&host.root.scope, &work.identity.work_id)?
        .context("team_work_missing")?;
    ensure!(
        bound.identity == work.identity
            && bound.origin == work.origin
            && bound.linked_thread_ids == work.linked_thread_ids
            && bound.revision.control_epoch == 0
            && bound.revision.accepted_input_sequence == 1
            && bound.revision.applied_input_sequence == 0,
        "team_published_binding_changed"
    );
    verify_owner(owner, thread)?;
    host.scope.verify()
}

pub(super) async fn run(
    host: &Host,
    graph_id: &str,
    assignment_id: &str,
    node: &wire::TeamNode,
    (owner, executor): (&continuous_work_mutation::ResidentTarget, &Executor),
    text: &str,
    cancel: CancellationToken,
) -> Result<Report> {
    let engine = &owner.engine;
    fresh(host, owner, node)?;
    let attempt = TurnAttemptIdentity {
        thread_id: node.source_thread_id.clone(),
        turn_id: format!("team-{assignment_id}"),
        attempt_id: format!("team-native-{}", uuid::Uuid::new_v4()),
    };
    let original = Message::user_text(text);
    let original_hash = hex_sha256(&serde_json::to_vec(&[&original])?);
    let fingerprint = hex_sha256(&serde_json::to_vec(&(
        graph_id,
        assignment_id,
        node,
        &original_hash,
    ))?);
    let history = engine.state.history_attempt_scope(attempt.clone())?;
    turn_attempts::begin(engine, &attempt, false, None, original_hash, fingerprint)?;
    let outcome = history
        .run(async {
            let state = &engine.state;
            let lifecycle = state.inspection_lifecycle_identity();
            let kcoder_state::UserInputStart::Accepted(pending) =
                state.try_begin_user_input(&lifecycle, original.clone())
            else {
                bail!("team_initial_input_unavailable")
            };
            let committed = pending.wait_with_witness().await?;
            ensure!(
                committed.attempt() == Some(&attempt)
                    && committed.matches_original(&original)
                    && committed.outcome() == kcoder_state::UserInputCommit::Durable
                    && turn_attempts::records(engine, &node.source_thread_id)?
                        .iter()
                        .any(|r| r.identity == attempt && r.completion.is_none()),
                "team_initial_input_unconfirmed"
            );
            verify_owner(owner, &node.source_thread_id)?;
            host.scope.verify()?;
            let source = WorkInputSource {
                kind: "team_prepared_v1".into(),
                instance_id: graph_id.into(),
                conversation_id: assignment_id.into(),
            };
            let work = admitted_work(host, node, &attempt);
            let NativeInitialWorkAdmission::Accepted(witness) = host
                .store
                .admit_initial_from_native(NativeInitialWorkRequest {
                    state,
                    scope: &host.root.scope,
                    work: work.clone(),
                    source: &source,
                    request_id: committed.uuid(),
                    committed: committed.clone(),
                    original_accepted: &original,
                    accepted_deliveries: vec![],
                    capacity: &owner.capacity,
                })
            else {
                bail!("team_publication_unconfirmed")
            };
            ensure!(
                witness.observer().observe_original(state).as_ref() == Some(&work),
                "team_original_unconfirmed"
            );
            (owner.retain)(witness)?;
            let claim = host
                .store
                .active_claim(&host.root.scope, &node.work_id)?
                .context("team_claim_missing")?;
            ensure!(
                claim.claim_id == assignment_id
                    && claim.thread_id == attempt.thread_id
                    && !claim.released,
                "team_claim_changed"
            );
            let graph = host.store.team_read(&host.root, &host.thread, graph_id)?.0;
            ensure!(
                graph.state == G::Running
                    && graph.attempts.iter().any(|a| a.attempt_id == assignment_id
                        && a.node_id == node.node_id
                        && a.state == kcoder_types::team_work::TeamAttemptState::Running),
                "stale_assignment"
            );
            // Recheck the frozen input basis, including prior results, after
            // publication. The bounded report adapter has no tools or hooks.
            host.store
                .team_dependencies(&host.root, graph_id, &node.node_id)?;
            verify_owner(owner, &node.source_thread_id)?;
            host.scope.verify()?;
            ensure!(
                committed.try_is_current()? && !cancel.is_cancelled(),
                "team_initial_input_changed"
            );
            verify_publication(host,owner,&work,&committed,&original)?;
            if let Some(reference) = &node.expert {
                integrations::agent_tasks::team_text_role(engine,reference)?;
            }
            let request=executor.start(engine,text,cancel.clone(),||{
                ensure!(Executor::for_node(engine,node)?.binding()==executor.binding(),"team_executor_changed");
                verify_owner(owner,&node.source_thread_id)?;
                host.scope.verify()
            });
            tokio::pin!(request);
            let result=loop {
                tokio::select!{
                    biased;
                    _=owner.connection_ended.cancelled()=>bail!("team_source_closed"),
                    result=&mut request=>break result?,
                    _=tokio::time::sleep(Duration::from_secs(2))=>{
                        verify_owner(owner,&node.source_thread_id)?;
                        let graph=host.store.team_read(&host.root,&host.thread,graph_id)?.0;
                        ensure!(matches!(graph.state,G::Running|G::Paused),"team_execution_revoked");
                    }
                }
            };
            verify_publication(host,owner,&work,&committed,&original)?;
            host.store.mark_input_applied(
                &host.root.scope,
                &node.work_id,
                &source,
                committed.uuid(),
                assignment_id,
                claim.owner_epoch,
                claim.control_epoch,
                AppliedInputReference {
                    attempt: attempt.clone(),
                    history_uuid: committed.uuid().into(),
                },
            )?;
            state
                .commit_message_with_uuid(
                    Message::assistant_text(&result.text),
                    &format!("team-output-{assignment_id}"),
                )
                .await?;
            state.flush_history().await?;
            Ok::<Report, anyhow::Error>(result)
        })
        .await;
    let status = if outcome.is_ok() {
        "completed"
    } else if cancel.is_cancelled() {
        "interrupted"
    } else {
        "failed"
    };
    turn_attempts::finish(
        engine,
        &attempt,
        status,
        outcome.is_err().then_some("team_activation_unconfirmed"),
        None,
        &turn_attempts::PartialOutput::default(),
    )?;
    outcome
}
