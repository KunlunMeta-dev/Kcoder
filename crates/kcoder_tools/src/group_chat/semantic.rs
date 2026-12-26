//! Semantic checks after the shape check. Faults name a known field path and say what to
//! send instead. They may list host-provided labels and identifiers, which the model
//! already sees, but never repeat model text, rankings or reasons.
use super::binding::{GroupVisibleLabel, unique};
use super::input::*;
use super::slot::{
    GroupProposedContent, ProposedBallots, ProposedDecision, ProposedDecisionList,
    ProposedDecisionOption, ProposedPlan,
};
use super::{
    GROUP_PLAN_MAX_MARKDOWN_CHARS, GROUP_SUBMISSION_MAX_LIST_ITEMS,
    GROUP_SUBMISSION_MAX_SHORT_TEXT_CHARS,
};
use kcoder_types::group_chat::{
    AcceptedArbitration, AcceptedConvergence, AcceptedFloorRequest, AcceptedMemberMessage,
    AcceptedPass, AcceptedProposal, AcceptedReview, ArbitratedDecision, Ballot, BallotChoice,
    BidTag, DecisionDraft, DecisionId, GROUP_MAX_EVIDENCE_EXCERPT_LINES,
    GROUP_MAX_EVIDENCE_PER_MESSAGE, GroupCallId, GroupMemberId, PlanAction, PlanAuditIssue,
    PlanAuditReport, PlanDecisionCoverage, ProposalReview, StanceChange, UnverifiedEvidenceRef,
};
use std::collections::BTreeSet;

pub(super) struct Fault {
    pub path: String,
    pub problem: String,
}

type Checked<T> = Result<T, Fault>;

fn fault(path: impl Into<String>, problem: impl Into<String>) -> Fault {
    Fault {
        path: path.into(),
        problem: problem.into(),
    }
}

fn filled(value: &str) -> bool {
    !value.trim().is_empty()
}

fn chars(value: &str) -> usize {
    value.chars().count()
}

fn short(path: &str, value: &str, required: bool) -> Checked<()> {
    if required && !filled(value) {
        return Err(fault(path, "must not be empty or blank"));
    }
    let count = chars(value);
    if count > GROUP_SUBMISSION_MAX_SHORT_TEXT_CHARS {
        return Err(fault(
            path,
            format!(
                "has {count} characters; shorten it to at most {GROUP_SUBMISSION_MAX_SHORT_TEXT_CHARS}"
            ),
        ));
    }
    Ok(())
}

fn items(path: &str, values: &[String]) -> Checked<()> {
    if values.len() > GROUP_SUBMISSION_MAX_LIST_ITEMS {
        return Err(fault(
            path,
            format!("must contain at most {GROUP_SUBMISSION_MAX_LIST_ITEMS} items"),
        ));
    }
    for (index, value) in values.iter().enumerate() {
        short(&format!("{path}[{index}]"), value, true)?;
    }
    Ok(())
}

fn joined<'a>(values: impl IntoIterator<Item = &'a str>) -> String {
    values.into_iter().collect::<Vec<_>>().join(", ")
}

pub(super) fn request_floor(input: RequestFloorInput) -> Checked<GroupProposedContent> {
    short("reason", &input.reason, true)?;
    let tag = match input.tag {
        BidTagInput::Add => BidTag::Add,
        BidTagInput::Challenge => BidTag::Challenge,
        BidTagInput::Object => BidTag::Object,
    };
    Ok(GroupProposedContent::FloorRequest(AcceptedFloorRequest {
        tag,
        importance: input.importance,
        reason: input.reason,
    }))
}

pub(super) fn pass_turn(input: PassTurnInput) -> Checked<GroupProposedContent> {
    if let Some(reason) = &input.reason {
        short("reason", reason, false)?;
    }
    let reason = input.reason.filter(|reason| filled(reason));
    Ok(GroupProposedContent::Pass(AcceptedPass { reason }))
}

pub(super) fn post_message(
    input: PostMessageInput,
    max_chars: usize,
    mentionable: &[GroupVisibleLabel<GroupMemberId>],
) -> Checked<GroupProposedContent> {
    if !filled(&input.content) {
        return Err(fault("content", "must not be empty or blank"));
    }
    let count = chars(&input.content);
    if count > max_chars {
        return Err(fault(
            "content",
            format!(
                "has {count} characters; shorten it to at most {max_chars} (evidence is not counted)"
            ),
        ));
    }
    let mut mentions = Vec::with_capacity(input.mentions.len());
    for (index, alias) in input.mentions.iter().enumerate() {
        let path = format!("mentions[{index}]");
        let Some(target) = mentionable.iter().find(|item| &item.label == alias) else {
            return Err(if mentionable.is_empty() {
                fault(
                    path,
                    "names nobody who can be mentioned in this call; send an empty mentions array",
                )
            } else {
                fault(
                    path,
                    format!(
                        "is not an exact member alias; use one of: {}",
                        joined(mentionable.iter().map(|item| item.label.as_str()))
                    ),
                )
            });
        };
        if mentions.contains(&target.id) {
            return Err(fault(
                path,
                "repeats an earlier mention; mention each member once",
            ));
        }
        mentions.push(target.id.clone());
    }
    let stance_change = match input.stance_change {
        None => None,
        Some(change) => {
            short("stanceChange.from", &change.from, true)?;
            short("stanceChange.to", &change.to, true)?;
            short("stanceChange.evidence", &change.evidence, true)?;
            Some(StanceChange {
                from: change.from,
                to: change.to,
                evidence: change.evidence,
            })
        }
    };
    if input.evidence.len() > GROUP_MAX_EVIDENCE_PER_MESSAGE {
        return Err(fault(
            "evidence",
            format!("must contain at most {GROUP_MAX_EVIDENCE_PER_MESSAGE} references"),
        ));
    }
    let mut evidence = Vec::with_capacity(input.evidence.len());
    for (index, item) in input.evidence.into_iter().enumerate() {
        evidence.push(evidence_ref(index, item)?);
    }
    Ok(GroupProposedContent::Message(AcceptedMemberMessage {
        content: input.content,
        mentions,
        question_for_user: input.question_for_user,
        stance_change,
        evidence,
    }))
}

fn evidence_ref(index: usize, item: EvidenceInput) -> Checked<UnverifiedEvidenceRef> {
    let path = |field: &str| format!("evidence[{index}].{field}");
    if !filled(&item.path) || item.path.chars().any(char::is_control) {
        return Err(fault(
            path("path"),
            "must be a non-empty single-line workspace path",
        ));
    }
    short(&path("path"), &item.path, true)?;
    if item.start_line == 0 {
        return Err(fault(path("startLine"), "must be 1 or greater"));
    }
    if item.end_line < item.start_line {
        return Err(fault(
            path("endLine"),
            "must be greater than or equal to startLine",
        ));
    }
    if item.end_line - item.start_line >= GROUP_MAX_EVIDENCE_EXCERPT_LINES {
        return Err(fault(
            path("endLine"),
            format!(
                "covers more than {GROUP_MAX_EVIDENCE_EXCERPT_LINES} lines; cite at most {GROUP_MAX_EVIDENCE_EXCERPT_LINES} lines"
            ),
        ));
    }
    let reference = UnverifiedEvidenceRef {
        path: item.path,
        start_line: item.start_line,
        end_line: item.end_line,
    };
    reference
        .validate_shape()
        .map_err(|_| fault(format!("evidence[{index}]"), "is not a valid file location"))?;
    Ok(reference)
}

pub(super) fn submit_proposal(
    input: SubmitProposalInput,
    max_chars: usize,
) -> Checked<GroupProposedContent> {
    short("title", &input.title, true)?;
    short("summary", &input.summary, false)?;
    if !filled(&input.markdown) {
        return Err(fault("markdown", "must not be empty or blank"));
    }
    let count = chars(&input.markdown);
    if count > max_chars {
        return Err(fault(
            "markdown",
            format!("has {count} characters; shorten it to at most {max_chars}"),
        ));
    }
    items("assumptions", &input.assumptions)?;
    items("risks", &input.risks)?;
    Ok(GroupProposedContent::Proposal(AcceptedProposal {
        title: input.title,
        summary: input.summary,
        markdown: input.markdown,
        assumptions: input.assumptions,
        risks: input.risks,
    }))
}

pub(super) fn submit_review(
    input: SubmitReviewInput,
    eligible: &[GroupVisibleLabel<GroupCallId>],
    own_label: Option<&str>,
) -> Checked<GroupProposedContent> {
    let listed = || joined(eligible.iter().map(|item| item.label.as_str()));
    let mut reviews = Vec::with_capacity(input.reviews.len());
    for (index, item) in input.reviews.into_iter().enumerate() {
        let path = format!("reviews[{index}].proposal");
        if own_label == Some(item.proposal.as_str()) {
            return Err(fault(
                path,
                format!("names your own proposal; review only: {}", listed()),
            ));
        }
        let Some(target) = eligible.iter().find(|entry| entry.label == item.proposal) else {
            return Err(fault(
                path,
                format!("is not a listed proposal label; use one of: {}", listed()),
            ));
        };
        if reviews
            .iter()
            .any(|review: &ProposalReview| review.proposal_call_id == target.id)
        {
            return Err(fault(path, "repeats a proposal; review each proposal once"));
        }
        items(&format!("reviews[{index}].strengths"), &item.strengths)?;
        items(&format!("reviews[{index}].problems"), &item.problems)?;
        items(&format!("reviews[{index}].questions"), &item.questions)?;
        reviews.push(ProposalReview {
            proposal_call_id: target.id.clone(),
            strengths: item.strengths,
            problems: item.problems,
            questions: item.questions,
        });
    }
    let missing: Vec<_> = eligible
        .iter()
        .filter(|entry| {
            !reviews
                .iter()
                .any(|review| review.proposal_call_id == entry.id)
        })
        .map(|entry| entry.label.as_str())
        .collect();
    if !missing.is_empty() {
        return Err(fault(
            "reviews",
            format!(
                "must contain one review for every listed proposal; add: {}",
                joined(missing)
            ),
        ));
    }
    Ok(GroupProposedContent::Review(AcceptedReview { reviews }))
}

pub(super) fn propose_decisions(input: ProposeDecisionsInput) -> Checked<GroupProposedContent> {
    let mut decisions = Vec::with_capacity(input.decisions.len());
    for (index, decision) in input.decisions.into_iter().enumerate() {
        let base = format!("decisions[{index}]");
        short(&format!("{base}.question"), &decision.question, true)?;
        if decision.options.len() < 2 {
            return Err(fault(
                format!("{base}.options"),
                "must contain at least two options",
            ));
        }
        let mut labels = BTreeSet::new();
        let mut options = Vec::with_capacity(decision.options.len());
        for (position, option) in decision.options.into_iter().enumerate() {
            let path = format!("{base}.options[{position}]");
            short(&format!("{path}.label"), &option.label, true)?;
            short(&format!("{path}.detail"), &option.detail, false)?;
            if !labels.insert(option.label.trim().to_string()) {
                return Err(fault(
                    format!("{path}.label"),
                    "repeats another option label of this decision; give each option a distinct label",
                ));
            }
            options.push(ProposedDecisionOption {
                label: option.label,
                detail: option.detail,
            });
        }
        decisions.push(ProposedDecision {
            question: decision.question,
            options,
        });
    }
    items("agreed", &input.agreed)?;
    Ok(GroupProposedContent::Decisions(ProposedDecisionList {
        decisions,
        agreed: input.agreed,
    }))
}

pub(super) fn submit_ballot(
    input: SubmitBallotInput,
    member: &GroupMemberId,
    ballot_revision: u32,
    frozen: &[DecisionDraft],
) -> Checked<GroupProposedContent> {
    let listed = || joined(frozen.iter().map(|draft| draft.decision_id.as_str()));
    let mut chosen: Vec<Option<(BallotChoice, String)>> = vec![None; frozen.len()];
    for (index, vote) in input.votes.into_iter().enumerate() {
        let base = format!("votes[{index}]");
        let Some(position) = frozen
            .iter()
            .position(|draft| draft.decision_id.as_str() == vote.decision)
        else {
            return Err(fault(
                format!("{base}.decision"),
                format!("is not a decision on this ballot; use one of: {}", listed()),
            ));
        };
        if chosen[position].is_some() {
            return Err(fault(
                format!("{base}.decision"),
                "repeats a decision; vote on each decision once",
            ));
        }
        let draft = &frozen[position];
        let options = || joined(draft.options.iter().map(|option| option.option_id.as_str()));
        let choice = if vote.abstain {
            if !vote.ranking.is_empty() {
                return Err(fault(
                    format!("{base}.ranking"),
                    "must be an empty array when abstain is true",
                ));
            }
            short(&format!("{base}.reason"), &vote.reason, false)?;
            BallotChoice::Abstain {}
        } else {
            let mut ranking = Vec::with_capacity(vote.ranking.len());
            for (rank, option) in vote.ranking.iter().enumerate() {
                let Some(known) = draft
                    .options
                    .iter()
                    .find(|candidate| candidate.option_id.as_str() == option)
                else {
                    return Err(fault(
                        format!("{base}.ranking[{rank}]"),
                        format!("is not an option of this decision; options: {}", options()),
                    ));
                };
                ranking.push(known.option_id.clone());
            }
            if !unique(&ranking) || ranking.len() != draft.options.len() {
                return Err(fault(
                    format!("{base}.ranking"),
                    format!(
                        "must rank every option of this decision exactly once: {}",
                        options()
                    ),
                ));
            }
            short(&format!("{base}.reason"), &vote.reason, true)?;
            BallotChoice::Ranked { ranking }
        };
        chosen[position] = Some((choice, vote.reason));
    }
    let missing: Vec<_> = frozen
        .iter()
        .zip(&chosen)
        .filter(|(_, choice)| choice.is_none())
        .map(|(draft, _)| draft.decision_id.as_str())
        .collect();
    if !missing.is_empty() {
        return Err(fault(
            "votes",
            format!(
                "must contain one vote for every decision (abstain explicitly if unsure); add: {}",
                joined(missing)
            ),
        ));
    }
    let mut ballots = Vec::with_capacity(frozen.len());
    for (draft, choice) in frozen.iter().zip(chosen) {
        let Some((choice, reason)) = choice else {
            return Err(fault("votes", "must contain one vote for every decision"));
        };
        let ballot = Ballot {
            decision_id: draft.decision_id.clone(),
            member_id: member.clone(),
            option_revision: draft.option_revision,
            ballot_revision,
            choice,
            reason,
        };
        ballot
            .validate_shape()
            .map_err(|_| fault("votes", "does not form a valid ballot"))?;
        ballots.push(ballot);
    }
    Ok(GroupProposedContent::Ballots(ProposedBallots { ballots }))
}

fn known_decision<'a>(known: &'a [DecisionId], value: &str) -> Option<&'a DecisionId> {
    known.iter().find(|decision| decision.as_str() == value)
}

pub(super) fn submit_plan(
    input: SubmitPlanInput,
    resolved: &[DecisionId],
) -> Checked<GroupProposedContent> {
    short("conclusion", &input.conclusion, true)?;
    if input.actions.len() > GROUP_SUBMISSION_MAX_LIST_ITEMS {
        return Err(fault(
            "actions",
            format!("lists too many steps; keep at most {GROUP_SUBMISSION_MAX_LIST_ITEMS}"),
        ));
    }
    let mut actions = Vec::with_capacity(input.actions.len());
    for (index, action) in input.actions.into_iter().enumerate() {
        short(&format!("actions[{index}].step"), &action.step, true)?;
        short(
            &format!("actions[{index}].verification"),
            &action.verification,
            true,
        )?;
        actions.push(PlanAction {
            step: action.step,
            verification: action.verification,
        });
    }
    if !filled(&input.markdown) {
        return Err(fault("markdown", "must not be empty or blank"));
    }
    let count = chars(&input.markdown);
    if count > GROUP_PLAN_MAX_MARKDOWN_CHARS {
        return Err(fault(
            "markdown",
            format!(
                "has {count} characters; shorten it to at most {GROUP_PLAN_MAX_MARKDOWN_CHARS}"
            ),
        ));
    }
    let listed = || {
        if resolved.is_empty() {
            "none is resolved, so send an empty decisionCoverage array".to_string()
        } else {
            format!(
                "use one of: {}",
                joined(resolved.iter().map(DecisionId::as_str))
            )
        }
    };
    let mut coverage: Vec<PlanDecisionCoverage> = Vec::with_capacity(input.decision_coverage.len());
    for (index, item) in input.decision_coverage.into_iter().enumerate() {
        let base = format!("decisionCoverage[{index}]");
        let Some(decision) = known_decision(resolved, &item.decision) else {
            return Err(fault(
                format!("{base}.decision"),
                format!("is not a resolved decision; {}", listed()),
            ));
        };
        if coverage.iter().any(|entry| &entry.decision_id == decision) {
            return Err(fault(
                format!("{base}.decision"),
                "repeats a decision; cover each resolved decision once",
            ));
        }
        short(&format!("{base}.section"), &item.section, true)?;
        coverage.push(PlanDecisionCoverage {
            decision_id: decision.clone(),
            section: item.section,
        });
    }
    let missing: Vec<_> = resolved
        .iter()
        .filter(|decision| !coverage.iter().any(|entry| &entry.decision_id == *decision))
        .map(DecisionId::as_str)
        .collect();
    if !missing.is_empty() {
        return Err(fault(
            "decisionCoverage",
            format!(
                "must cover every resolved decision once; add: {}",
                joined(missing)
            ),
        ));
    }
    Ok(GroupProposedContent::Plan(ProposedPlan {
        markdown: input.markdown,
        decision_coverage: coverage,
        conclusion: input.conclusion,
        actions,
    }))
}

pub(super) fn submit_audit(
    input: SubmitAuditInput,
    plan_version: u32,
    plan_sha256: &str,
    known: &[DecisionId],
) -> Checked<GroupProposedContent> {
    if input.faithful && !input.issues.is_empty() {
        return Err(fault(
            "faithful",
            "must be false when issues are reported, or send an empty issues array",
        ));
    }
    if !input.faithful && input.issues.is_empty() {
        return Err(fault(
            "issues",
            "must list at least one problem when faithful is false",
        ));
    }
    let mut issues = Vec::with_capacity(input.issues.len());
    for (index, issue) in input.issues.into_iter().enumerate() {
        let base = format!("issues[{index}]");
        short(&format!("{base}.problem"), &issue.problem, true)?;
        let decision_id = match issue.decision {
            None => None,
            Some(value) => match known_decision(known, &value) {
                Some(decision) => Some(decision.clone()),
                None => {
                    let hint = if known.is_empty() {
                        "this plan records no decision; omit it".to_string()
                    } else {
                        format!(
                            "use one of: {}, or omit it for an issue not tied to one decision",
                            joined(known.iter().map(DecisionId::as_str))
                        )
                    };
                    return Err(fault(
                        format!("{base}.decision"),
                        format!("is not a decision of this plan; {hint}"),
                    ));
                }
            },
        };
        issues.push(PlanAuditIssue {
            decision_id,
            problem: issue.problem,
        });
    }
    let report = PlanAuditReport {
        plan_version,
        plan_sha256: plan_sha256.to_string(),
        faithful: issues.is_empty(),
        issues,
    };
    report
        .validate_shape()
        .map_err(|_| fault("issues", "do not form a valid audit"))?;
    Ok(GroupProposedContent::Audit(report))
}

/// One choice and rationale for every open decision, each naming an option of it.
pub(super) fn submit_arbitration(
    input: SubmitArbitrationInput,
    open: &[DecisionDraft],
) -> Checked<GroupProposedContent> {
    let listed = || joined(open.iter().map(|draft| draft.decision_id.as_str()));
    let mut chosen: Vec<Option<ArbitratedDecision>> = vec![None; open.len()];
    for (index, item) in input.resolutions.into_iter().enumerate() {
        let base = format!("resolutions[{index}]");
        let Some(position) = open
            .iter()
            .position(|draft| draft.decision_id.as_str() == item.decision)
        else {
            return Err(fault(
                format!("{base}.decision"),
                format!(
                    "is not an open decision of this call; use one of: {}",
                    listed()
                ),
            ));
        };
        if chosen[position].is_some() {
            return Err(fault(
                format!("{base}.decision"),
                "repeats a decision; settle each decision once",
            ));
        }
        let draft = &open[position];
        let Some(option) = draft
            .options
            .iter()
            .find(|option| option.option_id.as_str() == item.chosen)
        else {
            return Err(fault(
                format!("{base}.chosen"),
                format!(
                    "is not an option of this decision; options: {}",
                    joined(draft.options.iter().map(|option| option.option_id.as_str()))
                ),
            ));
        };
        short(&format!("{base}.rationale"), &item.rationale, true)?;
        chosen[position] = Some(ArbitratedDecision {
            decision_id: draft.decision_id.clone(),
            option_revision: draft.option_revision,
            chosen: option.option_id.clone(),
            rationale: item.rationale,
        });
    }
    let missing: Vec<_> = open
        .iter()
        .zip(&chosen)
        .filter(|(_, item)| item.is_none())
        .map(|(draft, _)| draft.decision_id.as_str())
        .collect();
    if !missing.is_empty() {
        return Err(fault(
            "resolutions",
            format!(
                "must settle every open decision exactly once; add: {}",
                joined(missing)
            ),
        ));
    }
    Ok(GroupProposedContent::Arbitration(AcceptedArbitration {
        resolutions: chosen.into_iter().flatten().collect(),
    }))
}

/// The host's judgment of whether the discussion should close, with a reason.
pub(super) fn submit_convergence(input: SubmitConvergenceInput) -> Checked<GroupProposedContent> {
    short("reason", &input.reason, true)?;
    Ok(GroupProposedContent::Convergence(AcceptedConvergence {
        close: input.close,
        reason: input.reason,
    }))
}
