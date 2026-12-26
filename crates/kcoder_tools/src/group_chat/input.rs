//! Model input shapes of 11.3. Every struct rejects unknown fields, so a model cannot
//! attach an owner, call, revision, digest, receipt or verified evidence. These types
//! are private: nothing outside this module decodes model JSON into a group type.
use schemars::JsonSchema;
use serde::Deserialize;

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum BidTagInput {
    Add,
    Challenge,
    Object,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct RequestFloorInput {
    /// `add` for a new argument, `challenge` to dispute a point, `object` to raise a risk or error.
    pub tag: BidTagInput,
    /// 1 (minor) to 5 (critical). Display only; it does not change the speaking order.
    #[schemars(range(min = 1, max = 5))]
    pub importance: u8,
    /// One sentence saying what you would add.
    pub reason: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct PassTurnInput {
    /// Optional one-sentence reason.
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StanceChangeInput {
    pub from: String,
    pub to: String,
    /// The new argument or evidence that changed your position.
    pub evidence: String,
}

/// A file location to cite. The coordinator reads and checks it; send no excerpt.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EvidenceInput {
    /// Workspace-relative file path.
    pub path: String,
    // `GroupSubmissionToolName::schema` adds `maximum: u32::MAX`, so validators that
    // ignore `format: uint32` still reject values serde cannot decode.
    #[schemars(range(min = 1))]
    pub start_line: u32,
    /// At most 40 lines after `startLine`, inclusive.
    #[schemars(range(min = 1))]
    pub end_line: u32,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PostMessageInput {
    /// Markdown contribution. Its length limit excludes evidence.
    pub content: String,
    /// Exact aliases of members to address, such as "Member B".
    #[serde(default)]
    pub mentions: Vec<String>,
    /// Whether the message asks the user a question.
    #[serde(default)]
    pub question_for_user: bool,
    /// Set only when your position changed.
    #[serde(default)]
    pub stance_change: Option<StanceChangeInput>,
    #[serde(default)]
    #[schemars(length(max = 5))]
    pub evidence: Vec<EvidenceInput>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SubmitProposalInput {
    pub title: String,
    /// Short summary; may be empty.
    pub summary: String,
    /// The full proposal in Markdown.
    pub markdown: String,
    #[schemars(length(max = 64))]
    pub assumptions: Vec<String>,
    #[schemars(length(max = 64))]
    pub risks: Vec<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ReviewItemInput {
    /// Exact label of another member's proposal, such as "Proposal 2".
    pub proposal: String,
    #[serde(default)]
    #[schemars(length(max = 64))]
    pub strengths: Vec<String>,
    #[serde(default)]
    #[schemars(length(max = 64))]
    pub problems: Vec<String>,
    #[serde(default)]
    #[schemars(length(max = 64))]
    pub questions: Vec<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SubmitReviewInput {
    /// One review for every listed proposal other than your own.
    #[schemars(length(max = 64))]
    pub reviews: Vec<ReviewItemInput>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct DecisionOptionInput {
    pub label: String,
    #[serde(default)]
    pub detail: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct DecisionInput {
    pub question: String,
    /// At least two options with distinct labels.
    #[schemars(length(min = 2, max = 64))]
    pub options: Vec<DecisionOptionInput>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ProposeDecisionsInput {
    /// Open decisions; an empty array means everything is agreed.
    #[schemars(length(max = 64))]
    pub decisions: Vec<DecisionInput>,
    /// Points everyone already agrees on.
    #[serde(default)]
    #[schemars(length(max = 64))]
    pub agreed: Vec<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct VoteInput {
    /// Decision identifier, such as "d1".
    pub decision: String,
    /// Every option identifier of the decision exactly once, best first. Empty when abstaining.
    #[schemars(length(max = 64))]
    pub ranking: Vec<String>,
    pub abstain: bool,
    /// Required for a ranked vote; may be empty when abstaining.
    pub reason: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SubmitBallotInput {
    /// One vote for every decision on the ballot.
    #[schemars(length(max = 64))]
    pub votes: Vec<VoteInput>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct CoverageInput {
    /// Resolved decision identifier, such as "d1".
    pub decision: String,
    /// The plan section that records the decision.
    pub section: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SubmitPlanInput {
    /// The final conclusion in one or two sentences, even where members disagree.
    pub conclusion: String,
    /// Requested execution steps with a verification each. Empty for an answer or choice alone, including checks of the result.
    #[schemars(length(max = 64))]
    pub actions: Vec<PlanActionInput>,
    pub markdown: String,
    /// Exactly one entry per resolved decision; empty only when none is resolved.
    #[schemars(length(max = 64))]
    pub decision_coverage: Vec<CoverageInput>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct PlanActionInput {
    /// One concrete thing to do.
    pub step: String,
    /// How to tell that the step worked.
    pub verification: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct AuditIssueInput {
    /// Decision identifier, or omit it for an issue not tied to one decision.
    #[serde(default)]
    pub decision: Option<String>,
    pub problem: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SubmitAuditInput {
    /// True exactly when `issues` is empty.
    pub faithful: bool,
    #[schemars(length(max = 64))]
    pub issues: Vec<AuditIssueInput>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ArbitrationInput {
    /// Open decision identifier, such as "d1".
    pub decision: String,
    /// The chosen option identifier of that decision.
    pub chosen: String,
    /// Why this option, weighing the votes and reasons you were shown.
    pub rationale: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SubmitArbitrationInput {
    /// Exactly one entry for every open decision of this call.
    #[schemars(length(max = 64))]
    pub resolutions: Vec<ArbitrationInput>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SubmitConvergenceInput {
    /// True to close the discussion and list the decisions now.
    pub close: bool,
    /// Why, in one or two sentences the user will read.
    pub reason: String,
}
