//! The host checks a selected file against a committed Git blob. Only the
//! enrolled reviewer may sign the result of the two original assignments.
use super::*;
use kcoder_types::team_work::feedback::{commit, lower_hex};
use kcoder_workspace_resources::team_verify;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Reviewer {
    id: String,
    public_key: String,
}

pub(super) fn reviewer() -> Option<Reviewer> {
    let value = std::env::var("KCODER_TEAM_FEEDBACK_REVIEWER").ok()?;
    if value.len() > 512 {
        return None;
    }
    let role: Reviewer = serde_json::from_str(&value).ok()?;
    (valid_id(&role.id)
        && lower_hex(&role.public_key, 64)
        && role.public_key.bytes().any(|b| b != b'0'))
    .then_some(role)
}

// Called on the existing blocking preparation worker. No store or session
// lock is held while awaiting local read-only Git commands.
pub(super) async fn prepare(
    host: Host,
    method: &str,
    params: Value,
    owner: continuous_work_mutation::ResidentTarget,
) -> Result<Prepared> {
    let role = reviewer().context("feedback_disabled")?;
    owner.verify(&host.thread)?;
    ensure!(
        !role.id.eq_ignore_ascii_case(&host.root.scope.account_id),
        "feedback_self_review"
    );
    let id = params["graphId"]
        .as_str()
        .context("missing_graph")?
        .to_owned();
    let (graph, operation) = host.read(&id)?;
    let root = host.engine.state.cwd();
    let mut policy = kcoder_state::continuous_work::TeamHostPolicy::default();
    let mut response = Value::Null;
    let mut command = None;
    if method == "team/feedback/assign" {
        let q: wire::TeamFeedbackAssign = serde_json::from_value(params)?;
        ensure!(
            q.graph_revision == graph.graph_revision,
            "feedback_parent_changed"
        );
        let spec = q.spec;
        let base =
            team_verify::feedback_source(&root, &spec.path, &spec.file_digest, spec.line).await?;
        let a = wire::TeamFeedbackAssignment {
            parent_id: id.clone(),
            parent_revision: q.graph_revision,
            base,
            reviewer: role.id,
            reviewer_key: role.public_key,
            spec,
        };
        ensure!(q.request_id == a.request_id(), "feedback_request_mismatch");
        let (title, nodes) = a.plan(&graph).context("feedback_invalid_selection")?;
        host.validate(&nodes)?;
        policy.feedback_assignment = Some(a);
        command = Some((
            q.request_id,
            TeamCommand::Save {
                title,
                nodes,
                graph_id: None,
                revision: None,
            },
        ));
    } else {
        let record = host.store.team_feedback(&host.root, &graph)?;
        let a = &record.assignment;
        ensure!(
            role.id == a.reviewer && role.public_key == a.reviewer_key,
            "feedback_reviewer_changed"
        );
        let head = team_verify::feedback_head(&root, &a.spec.path, &a.base)
            .await
            .ok();
        match method {
            "team/feedback/read" => {
                let _: wire::TeamRead = serde_json::from_value(params)?;
                let challenge = if let Some(head) = &head
                    && graph.state == G::WaitingReview
                {
                    Some(
                        host.store
                            .team_feedback_challenge(&host.root, &graph, head)?,
                    )
                } else {
                    None
                };
                let current = head
                    .as_ref()
                    .is_some_and(|h| record.receipt.as_ref().is_none_or(|r| &r.head == h));
                let feedback = wire::TeamFeedbackView {
                    graph_id: id.clone(),
                    graph_revision: graph.graph_revision,
                    record,
                    head,
                    challenge,
                    current,
                };
                response = json!({"graph":graph,"operation":operation,"feedback":feedback});
            }
            "team/feedback/review" => {
                let q: wire::TeamFeedbackReview = serde_json::from_value(params)?;
                ensure!(
                    commit(&q.head)
                        && head.as_ref() == Some(&q.head)
                        && lower_hex(&q.signature, 128),
                    "feedback_stale"
                );
                let action = match q.decision.as_str() {
                    "approve" => "approve",
                    "return" => "reject",
                    _ => bail!("feedback_invalid_outcome"),
                };
                policy.feedback_decision = Some(wire::TeamFeedbackDecision {
                    revision: q.graph_revision,
                    result_id: q.result_id.clone(),
                    head: q.head,
                    request_id: q.request_id.clone(),
                    decision: q.decision,
                    signature: q.signature,
                });
                command = Some((
                    q.request_id,
                    TeamCommand::Review {
                        graph_id: id.clone(),
                        revision: q.graph_revision,
                        result_id: q.result_id,
                        action: action.into(),
                    },
                ));
            }
            _ => bail!("feedback_unknown_method"),
        }
    }
    owner.verify(&host.thread)?;
    host.scope.verify()?;
    ensure!(host.read(&id)?.0 == graph, "feedback_graph_changed");
    Ok(Prepared {
        host,
        response,
        command,
        nodes: graph.nodes,
        launch: false,
        policy,
    })
}
