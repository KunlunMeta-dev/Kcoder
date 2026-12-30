//! A local follow-up keeps the original operator separate from an enrolled
//! offline reviewer. Neither the client nor an execution report is a signer.
use super::*;
use kcoder_types::team_work::feedback::{
    TeamFeedbackAssignment, TeamFeedbackDecision, TeamFeedbackRecord, commit, lower_hex,
};
use ring::signature;

const ASSIGN: &str = "team/feedback/assign";
const REVIEW: &str = "team/feedback/review";

fn bytes<const N: usize>(hex: &str) -> Result<[u8; N]> {
    ensure!(lower_hex(hex, N * 2), "feedback_encoding");
    let mut result = [0; N];
    for (i, v) in result.iter_mut().enumerate() {
        *v = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16)?;
    }
    Ok(result)
}

pub(super) fn identify(
    policy: &TeamHostPolicy,
    cmd: &TeamCommand,
    method: &'static str,
    digest: String,
) -> Result<(&'static str, String)> {
    match (&policy.feedback_assignment, &policy.feedback_decision, cmd) {
        (None, None, _) => Ok((method, digest)),
        (
            Some(a),
            None,
            TeamCommand::Save {
                graph_id: None,
                revision: None,
                ..
            },
        ) => Ok((ASSIGN, hash(&(ASSIGN, digest, a))?)),
        (None, Some(d), TeamCommand::Review { .. }) => Ok((REVIEW, hash(&(REVIEW, digest, d))?)),
        _ => bail!("feedback_bad_request"),
    }
}

fn signer(a: &TeamFeedbackAssignment, root: &WorkIdentity) -> bool {
    a.valid() && !a.reviewer.eq_ignore_ascii_case(&root.scope.account_id)
}

pub(super) fn new_record(
    ledger: &TeamLedger,
    root: &WorkIdentity,
    request: &str,
    assignment: Option<&TeamFeedbackAssignment>,
    title: &str,
    nodes: &[TeamNode],
) -> Result<Option<TeamFeedbackRecord>> {
    let alternate = if assignment.is_some() {
        "team/plan/save"
    } else {
        ASSIGN
    };
    ensure!(
        !ledger
            .operations
            .contains_key(&hash(&(root, alternate, request))?),
        "request_conflict"
    );
    let Some(a) = assignment else { return Ok(None) };
    let original = ledger.get(root, &a.parent_id)?;
    ensure!(
        signer(a, root) && original.feedback.is_none() && request == a.request_id(),
        "feedback_forbidden"
    );
    let (expected, steps) = a
        .plan(&original.graph)
        .context("feedback_assignment_changed")?;
    ensure!(
        expected == title && nodes == steps,
        "feedback_assignment_changed"
    );
    Ok(Some(TeamFeedbackRecord {
        assignment: a.clone(),
        receipt: None,
    }))
}

// Freeze all visible inputs; the signer receives no account credentials, source
// bytes, report bodies, personal descriptions or model instructions.
fn challenge(
    root: &WorkIdentity,
    g: &TeamGraph,
    a: &TeamFeedbackAssignment,
    revision: u64,
    head: &str,
) -> Result<String> {
    ensure!(
        signer(a, root) && commit(head) && revision > 0 && g.nodes.len() == 2,
        "feedback_stale"
    );
    let attempts = g
        .nodes
        .iter()
        .map(|node| {
            let attempt = g
                .attempts
                .iter()
                .rev()
                .find(|t| t.node_id == node.node_id)
                .filter(|t| t.state == A::Verified)
                .context("feedback_unverified")?;
            Ok((&node.node_id, &node.work_id, &attempt.attempt_id))
        })
        .collect::<Result<Vec<_>>>()?;
    let result_id = g.result_id.as_deref().context("feedback_unverified")?;
    Ok(serde_json::to_string(&serde_json::json!({
       "protocol":"kcoder.feedback.review.v1","scope":hash(root)?,"graphId":g.graph_id,
       "graphRevision":revision,"resultId":result_id,"assignment":a,"attempts":attempts,"head":head
    }))?)
}

fn authenticate(
    root: &WorkIdentity,
    g: &TeamGraph,
    a: &TeamFeedbackAssignment,
    d: &TeamFeedbackDecision,
) -> Result<()> {
    ensure!(
        matches!(d.decision.as_str(), "approve" | "return")
            && g.result_id.as_ref() == Some(&d.result_id),
        "feedback_stale"
    );
    let ticket = challenge(root, g, a, d.revision, &d.head)?;
    let message = format!("{ticket}\n{}", d.decision);
    signature::UnparsedPublicKey::new(&signature::ED25519, bytes::<32>(&a.reviewer_key)?)
        .verify(message.as_bytes(), &bytes::<64>(&d.signature)?)
        .map_err(|_| anyhow::anyhow!("feedback_signature_invalid"))
}

pub(super) fn review(
    root: &WorkIdentity,
    g: &TeamGraph,
    record: Option<&mut TeamFeedbackRecord>,
    decision: Option<&TeamFeedbackDecision>,
    request: &str,
    action: &str,
) -> Result<()> {
    let Some(r) = record else {
        ensure!(decision.is_none(), "feedback_missing");
        return Ok(());
    };
    if action == "reject" && decision.is_none() {
        return Ok(());
    }
    let d = decision.context("feedback_reviewer_required")?;
    ensure!(
        r.receipt.is_none()
            && d.request_id == request
            && d.revision == g.graph_revision
            && matches!(
                (action, d.decision.as_str()),
                ("approve", "approve") | ("reject", "return")
            ),
        "feedback_stale"
    );
    authenticate(root, g, &r.assignment, d)?;
    r.receipt = Some(d.clone());
    Ok(())
}

pub(super) fn validate_receipt(e: &Entry, op: &TeamOperation) -> Result<()> {
    match op.method.as_str() {
        ASSIGN => ensure!(
            e.feedback
                .as_ref()
                .is_some_and(|r| r.assignment.request_id() == op.request_id),
            "feedback_assignment_missing"
        ),
        REVIEW => ensure!(
            e.feedback
                .as_ref()
                .and_then(|r| r.receipt.as_ref())
                .is_some_and(|r| r.request_id == op.request_id),
            "feedback_reviewer_required"
        ),
        _ => {}
    }
    Ok(())
}

pub(super) fn validate(e: &Entry, ledger: &TeamLedger) -> Result<()> {
    let Some(record) = &e.feedback else {
        return Ok(());
    };
    let a = &record.assignment;
    let parent = ledger.get(&e.root, &a.parent_id)?;
    let g = &e.graph;
    let key = hash(&(&e.root, ASSIGN, a.request_id()))?;
    let op = ledger
        .operations
        .get(&key)
        .context("feedback_assignment_missing")?;
    let cmd = TeamCommand::Save {
        title: g.title.clone(),
        nodes: g.nodes.clone(),
        graph_id: None,
        revision: None,
    };
    let expected = hash(&(ASSIGN, hash(&(&e.root, &g.thread_id, &cmd))?, a))?;
    ensure!(
        signer(a, &e.root)
            && parent.feedback.is_none()
            && parent.graph.graph_revision >= a.parent_revision
            && op.operation.graph_id == g.graph_id
            && op.digest == expected
            && g.nodes.len() == 2
            && g.nodes[0].node_id == "implement"
            && g.nodes[0].depends_on.is_empty()
            && g.nodes[1].node_id == "review"
            && g.nodes[1].depends_on == ["implement"],
        "feedback_assignment_changed"
    );
    if let Some(d) = &record.receipt {
        let key = hash(&(&e.root, REVIEW, &d.request_id))?;
        let command = TeamCommand::Review {
            graph_id: g.graph_id.clone(),
            revision: d.revision,
            result_id: d.result_id.clone(),
            action: if d.decision == "approve" {
                "approve".into()
            } else {
                "reject".into()
            },
        };
        let expected = hash(&(REVIEW, hash(&(&e.root, &g.thread_id, &command))?, d))?;
        ensure!(
            g.graph_revision > d.revision
                && matches!(
                    (g.state, d.decision.as_str()),
                    (G::Completed, "approve") | (G::Stopped, "return")
                )
                && ledger
                    .operations
                    .get(&key)
                    .is_some_and(|r| r.operation.graph_id == g.graph_id && r.digest == expected),
            "feedback_stale"
        );
        authenticate(&e.root, g, a, d)?;
    } else {
        ensure!(g.state != G::Completed, "feedback_reviewer_required");
    }
    Ok(())
}

impl ContinuousWorkStore {
    pub fn team_feedback(&self, root: &WorkIdentity, g: &TeamGraph) -> Result<TeamFeedbackRecord> {
        self.read(|data| {
            original(data, root, &g.thread_id)?;
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, &g.graph_id)?;
            ensure!(entry.graph == *g, "stale_revision");
            entry.feedback.clone().context("feedback_missing")
        })
    }

    pub fn team_feedback_challenge(
        &self,
        root: &WorkIdentity,
        g: &TeamGraph,
        head: &str,
    ) -> Result<String> {
        self.read(|data| {
            original(data, root, &g.thread_id)?;
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, &g.graph_id)?;
            let record = entry.feedback.as_ref().context("feedback_missing")?;
            ensure!(
                entry.graph == *g
                    && g.state == G::WaitingReview
                    && record.receipt.is_none()
                    && entry.basis == demands(data, root, &g.thread_id, &g.nodes)?,
                "feedback_stale"
            );
            validation::ready(data, root, g, true)?;
            challenge(root, g, &record.assignment, g.graph_revision, head)
        })
    }
}
