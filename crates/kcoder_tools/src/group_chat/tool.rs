//! The eleven per-call submission tools and the factory that composes them for one call.
use super::binding::{CallRules, GroupCallToolsRequest, GroupToolBindingError, bind};
use super::input::*;
use super::semantic::{self, Fault};
use super::shape;
use super::slot::{
    GroupProposedContent, GroupSubmissionHandle, InvalidOutcome, Refusal, SlotShared,
};
use super::{GROUP_PLAN_MAX_MARKDOWN_CHARS, GROUP_SUBMISSION_MAX_SHORT_TEXT_CHARS};
use crate::{Tool, ToolContext, ToolError, ToolOutput, ToolRegistry, clean_schema};
use async_trait::async_trait;
use kcoder_types::group_chat::GroupCallPurpose;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::sync::Arc;

/// The exact tool names of plan section 11.3.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GroupSubmissionToolName {
    RequestFloor,
    PassTurn,
    PostMessage,
    SubmitProposal,
    SubmitReview,
    ProposeDecisions,
    SubmitBallot,
    SubmitPlan,
    SubmitAudit,
    SubmitArbitration,
    SubmitConvergence,
}

impl GroupSubmissionToolName {
    pub const ALL: [Self; 11] = [
        Self::RequestFloor,
        Self::PassTurn,
        Self::PostMessage,
        Self::SubmitProposal,
        Self::SubmitReview,
        Self::ProposeDecisions,
        Self::SubmitBallot,
        Self::SubmitPlan,
        Self::SubmitAudit,
        Self::SubmitArbitration,
        Self::SubmitConvergence,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::RequestFloor => "RequestFloor",
            Self::PassTurn => "PassTurn",
            Self::PostMessage => "PostMessage",
            Self::SubmitProposal => "SubmitProposal",
            Self::SubmitReview => "SubmitReview",
            Self::ProposeDecisions => "ProposeDecisions",
            Self::SubmitBallot => "SubmitBallot",
            Self::SubmitPlan => "SubmitPlan",
            Self::SubmitAudit => "SubmitAudit",
            Self::SubmitArbitration => "SubmitArbitration",
            Self::SubmitConvergence => "SubmitConvergence",
        }
    }

    /// The tools offered to a call of this purpose. A summary and a recorder answer have none
    /// in this build: both are plain text over the record they are given.
    pub fn for_purpose(purpose: &GroupCallPurpose) -> &'static [Self] {
        match purpose {
            GroupCallPurpose::FloorBid { .. } => &[Self::RequestFloor, Self::PassTurn],
            GroupCallPurpose::Speak { .. } => &[Self::PostMessage, Self::PassTurn],
            GroupCallPurpose::Proposal {} => &[Self::SubmitProposal],
            GroupCallPurpose::Review {} => &[Self::SubmitReview],
            GroupCallPurpose::ListDecisions {} => &[Self::ProposeDecisions],
            GroupCallPurpose::Ballot { .. } => &[Self::SubmitBallot],
            GroupCallPurpose::Draft { .. } => &[Self::SubmitPlan],
            GroupCallPurpose::Audit { .. } => &[Self::SubmitAudit],
            GroupCallPurpose::Arbitrate {} => &[Self::SubmitArbitration],
            GroupCallPurpose::Converge { .. } => &[Self::SubmitConvergence],
            GroupCallPurpose::Summary {}
            | GroupCallPurpose::RecorderAnswer { .. }
            | GroupCallPurpose::ConsultAnswer { .. }
            | GroupCallPurpose::MessageSummary { .. }
            | GroupCallPurpose::Minutes {} => &[],
        }
    }

    /// The schema of one bound call: the generated shape plus every hard text bound the
    /// tool enforces, including this room's speech or proposal limit.
    fn schema(self, rules: &CallRules) -> Value {
        let mut schema = self.base_schema();
        for (pointer, max) in self.text_bounds(rules) {
            if let Some(Value::Object(node)) = schema.pointer_mut(&pointer) {
                node.insert("maxLength".to_string(), Value::from(max));
            } else {
                debug_assert!(false, "{self}: schema has no node at {pointer}");
            }
        }
        if let (Self::SubmitReview, CallRules::Review { eligible, .. }) = (self, rules) {
            if let Some(Value::Object(items)) = schema.pointer_mut("/properties/reviews") {
                items.insert("minItems".into(), Value::from(eligible.len()));
                items.insert("maxItems".into(), Value::from(eligible.len()));
            }
            if !eligible.is_empty()
                && let Some(Value::Object(label)) =
                    schema.pointer_mut("/definitions/ReviewItemInput/properties/proposal")
            {
                label.insert(
                    "enum".into(),
                    eligible
                        .iter()
                        .map(|entry| Value::from(entry.label.as_str()))
                        .collect(),
                );
            }
        }
        if self == Self::PostMessage {
            for field in ["startLine", "endLine"] {
                let pointer = format!("/definitions/EvidenceInput/properties/{field}");
                if let Some(Value::Object(node)) = schema.pointer_mut(&pointer) {
                    node.insert("maximum".to_string(), Value::from(u32::MAX));
                }
            }
        }
        schema
    }

    /// JSON pointers of bounded string schemas and their Unicode character limits.
    fn text_bounds(self, rules: &CallRules) -> Vec<(String, u64)> {
        let short = GROUP_SUBMISSION_MAX_SHORT_TEXT_CHARS as u64;
        let policy = match rules {
            CallRules::Speak { max_chars, .. } | CallRules::Proposal { max_chars } => {
                *max_chars as u64
            }
            _ => short,
        };
        let root = |field: &str| format!("/properties/{field}");
        let nested =
            |definition: &str, field: &str| format!("/definitions/{definition}/properties/{field}");
        let items = |pointer: String| format!("{pointer}/items");
        let mut bounds: Vec<(String, u64)> = Vec::new();
        let mut add = |pointer: String, max: u64| bounds.push((pointer, max));
        match self {
            Self::RequestFloor | Self::PassTurn => add(root("reason"), short),
            Self::PostMessage => {
                add(root("content"), policy);
                for field in ["from", "to", "evidence"] {
                    add(nested("StanceChangeInput", field), short);
                }
                add(nested("EvidenceInput", "path"), short);
            }
            Self::SubmitProposal => {
                add(root("title"), short);
                add(root("summary"), short);
                add(root("markdown"), policy);
                add(items(root("assumptions")), short);
                add(items(root("risks")), short);
            }
            Self::SubmitReview => {
                for field in ["strengths", "problems", "questions"] {
                    add(items(nested("ReviewItemInput", field)), short);
                }
            }
            Self::ProposeDecisions => {
                add(nested("DecisionInput", "question"), short);
                add(nested("DecisionOptionInput", "label"), short);
                add(nested("DecisionOptionInput", "detail"), short);
                add(items(root("agreed")), short);
            }
            Self::SubmitBallot => add(nested("VoteInput", "reason"), short),
            Self::SubmitPlan => {
                add(root("conclusion"), short);
                add(nested("PlanActionInput", "step"), short);
                add(nested("PlanActionInput", "verification"), short);
                add(root("markdown"), GROUP_PLAN_MAX_MARKDOWN_CHARS as u64);
                add(nested("CoverageInput", "section"), short);
            }
            Self::SubmitAudit => add(nested("AuditIssueInput", "problem"), short),
            Self::SubmitArbitration => add(nested("ArbitrationInput", "rationale"), short),
            Self::SubmitConvergence => add(root("reason"), short),
        }
        bounds
    }

    /// The per-call limits a description states; the schema carries the rest.
    fn limits(self, rules: &CallRules) -> String {
        match (self, rules) {
            (Self::PostMessage, CallRules::Speak { max_chars, .. }) => {
                format!(" content allows at most {max_chars} Unicode characters.")
            }
            (Self::SubmitProposal, CallRules::Proposal { max_chars }) => {
                format!(" markdown allows at most {max_chars} Unicode characters.")
            }
            (Self::SubmitReview, CallRules::Review { eligible, .. }) => {
                let labels: Vec<_> = eligible.iter().map(|entry| entry.label.as_str()).collect();
                format!(
                    " Required proposal labels for this call (use each exactly once): {}.",
                    serde_json::json!(labels)
                )
            }
            (Self::SubmitBallot, CallRules::Ballot { decisions, .. }) => {
                let ballot: Vec<_> = decisions.iter().map(|draft| {
                    let options: Vec<_> = draft.options.iter().map(|option| option.option_id.as_str()).collect();
                    serde_json::json!({"decision": draft.decision_id.as_str(), "optionIds": options})
                }).collect();
                format!(
                    " Frozen ballot identifiers: {}. Include one vote per decision. Rank its option IDs in your own preference order or abstain with an empty ranking.",
                    serde_json::json!(ballot)
                )
            }
            (Self::SubmitPlan, _) => format!(
                " markdown allows at most {GROUP_PLAN_MAX_MARKDOWN_CHARS} Unicode characters."
            ),
            _ => String::new(),
        }
    }

    fn base_schema(self) -> Value {
        use schemars::schema_for;
        clean_schema(match self {
            Self::RequestFloor => schema_for!(RequestFloorInput),
            Self::PassTurn => schema_for!(PassTurnInput),
            Self::PostMessage => schema_for!(PostMessageInput),
            Self::SubmitProposal => schema_for!(SubmitProposalInput),
            Self::SubmitReview => schema_for!(SubmitReviewInput),
            Self::ProposeDecisions => schema_for!(ProposeDecisionsInput),
            Self::SubmitBallot => schema_for!(SubmitBallotInput),
            Self::SubmitPlan => schema_for!(SubmitPlanInput),
            Self::SubmitAudit => schema_for!(SubmitAuditInput),
            Self::SubmitArbitration => schema_for!(SubmitArbitrationInput),
            Self::SubmitConvergence => schema_for!(SubmitConvergenceInput),
        })
    }

    fn description(self) -> &'static str {
        match self {
            Self::RequestFloor => {
                "Ask for the floor because you would add a new argument, correct an error or raise a risk. \
                 tag is add, challenge or object; importance is 1-5 and only displayed; reason is one sentence. \
                 The round is fixed by the host. Call PassTurn instead if you have nothing new."
            }
            Self::PassTurn => {
                "Decline this turn because you have nothing new to add. reason is optional."
            }
            Self::PostMessage => {
                "Post your one focused contribution. content is Markdown within the room's character limit \
                 (evidence is not counted). mentions are exact member aliases you were shown. \
                 stanceChange is set only when your position changed and needs from, to and evidence. \
                 evidence holds up to 5 file locations {path,startLine,endLine} of at most 40 lines each; \
                 the coordinator reads them itself, so send no excerpt. Example shape: \
                 evidence: [{\"path\":\"src/example.rs\",\"startLine\":10,\"endLine\":12}]. Replace the path \
                 and numeric line bounds with locations you actually read; never quote line numbers as strings. \
                 Call PassTurn if it is no longer needed."
            }
            Self::SubmitProposal => {
                "Submit your proposal. title and markdown are required and non-blank; markdown stays within the \
                 room's proposal character limit. summary may be empty; assumptions and risks are arrays of \
                 non-blank strings."
            }
            Self::SubmitReview => {
                "Review every other proposal you were shown: one entry per listed label, never your own. \
                 strengths, problems and questions are arrays of non-blank strings and may be empty. \
                 Example shape: reviews: [{\"proposal\":\"Proposal 2\",\"strengths\":[],\"problems\":[\"A concrete issue\"],\"questions\":[]}]. \
                 Replace the proposal label and content with the actual review. Keep the three collections as \
                 JSON arrays, including [] when empty; never use a string, object or null instead."
            }
            Self::ProposeDecisions => {
                "List the open decisions. Each has a non-blank question and at least two options with distinct \
                 non-blank labels and an optional detail. Do not invent identifiers; the host assigns them. \
                 Put a unique result determined by the inputs in agreed. Use decisions: [] if no choice remains."
            }
            Self::SubmitBallot => {
                "Vote on every decision of the ballot exactly once, independently. For a vote, ranking lists \
                 every option identifier of that decision exactly once, best first, and reason is required. \
                 If you lack the knowledge, set abstain to true with an empty ranking; reason may then be empty. \
                 Ballots stay private until the coordinator reveals them."
            }
            Self::SubmitPlan => {
                "Submit the room's conclusion and plan. conclusion (required) states the final conclusion in one or \
                 two sentences; decide even where members disagree, votes tied or material is incomplete, and say \
                 what it rests on. For an answer or a choice alone, put its evidence and checks in markdown and submit actions: []. \
                 Only include actions for requested future work. Each step is one \
                 concrete thing to do and verification how to tell it worked. Drafting a plan does not carry it \
                 out. markdown is the full plan text. decisionCoverage has exactly one entry per resolved decision \
                 you were shown. Each entry has exactly two string fields: decision (the resolved decisionId \
                 string from context, not a field named decisionId) and section (where the plan records it). \
                 Example: decisionCoverage: [{\"decision\":\"d1\",\"section\":\"Decision and next steps\"}]. \
                 Replace d1 with the actual resolved identifier. Send an empty array only when no decision is \
                 resolved. Do not copy the public plan DTO field names into this tool input. The host assigns \
                 the version and digest."
            }
            Self::SubmitAudit => {
                "Check the plan against the user request, recorded decisions and minority opinions. Report unrequested execution steps in either markdown or actions as an issue. \
                 faithful is true exactly when issues is empty. Each issue has a non-blank problem and, when it \
                 concerns one decision, that decision identifier. The audited plan version is fixed by the host."
            }
            Self::SubmitArbitration => {
                "Settle every decision the vote left open, as the room's arbiter. resolutions has exactly one \
                 entry per open decision you were shown: decision is its identifier, chosen is one of its option \
                 identifiers and rationale (required) explains the choice from the votes, reasons and user \
                 corrections you were shown. Choose the best option for the user's goal, not your own proposal."
            }
            Self::SubmitConvergence => {
                "As the room's host, judge whether the discussion has given enough to list the open decisions \
                 and settle them. Set close to true when further discussion is unlikely to change the plan \
                 materially, even if disagreements remain: they are settled by vote and arbitration next. Set \
                 close to false only for a specific question the members still need to discuss, and name it. \
                 reason (required) is one or two sentences for the user."
            }
        }
    }
}

impl std::fmt::Display for GroupSubmissionToolName {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

const SHARED_RULES: &str = " Other text fields allow at most 8000 Unicode characters and lists at most 64 \
items; the input schema's maxLength and maxItems state every hard limit. Rules the schema cannot express \
(non-blank text, exact labels, complete rankings or coverage, faithful matching issues) are checked on submit. \
Only one submission of this call succeeds, across all offered submission tools, and it cannot be replaced. \
An invalid call can be corrected at most twice. The result stays in this call's private memory; it is not \
published or saved until the coordinator accepts it.";

/// One submission tool bound to one call's slot. Schema and description are computed
/// once from the binding and never change afterwards.
struct GroupSubmissionTool {
    name: GroupSubmissionToolName,
    schema: Value,
    description: String,
    shared: Arc<SlotShared>,
}

/// The tools and host handle of one member call.
pub struct GroupCallTools {
    tools: Vec<Arc<dyn Tool>>,
    handle: GroupSubmissionHandle,
}

impl GroupCallTools {
    /// Validates the binding and builds the tools of its purpose. A rejected request
    /// creates no tool and no slot.
    pub fn new(request: GroupCallToolsRequest) -> Result<Self, GroupToolBindingError> {
        let (binding, rules) = bind(request)?;
        let names = GroupSubmissionToolName::for_purpose(&binding.purpose);
        let shared = Arc::new(SlotShared::new(binding, rules));
        let tools = names
            .iter()
            .map(|name| {
                Arc::new(GroupSubmissionTool {
                    name: *name,
                    schema: name.schema(&shared.rules),
                    description: format!(
                        "{}{}{SHARED_RULES}",
                        name.description(),
                        name.limits(&shared.rules)
                    ),
                    shared: Arc::clone(&shared),
                }) as Arc<dyn Tool>
            })
            .collect();
        Ok(Self {
            tools,
            handle: GroupSubmissionHandle { shared },
        })
    }

    pub fn names(&self) -> Vec<String> {
        self.tools.iter().map(|tool| tool.name()).collect()
    }

    pub fn tools(&self) -> &[Arc<dyn Tool>] {
        &self.tools
    }

    pub fn handle(&self) -> &GroupSubmissionHandle {
        &self.handle
    }

    /// A registry holding only these tools.
    pub fn registry(&self) -> ToolRegistry {
        let mut registry = ToolRegistry::new();
        let conflicts = registry.extend(self.tools.iter().cloned());
        debug_assert!(conflicts.is_empty(), "per-call tool names are distinct");
        registry
    }

    /// `base` plus these tools. Any name collision fails without a partial registry.
    pub fn extend_registry(
        &self,
        base: &ToolRegistry,
    ) -> Result<ToolRegistry, Vec<Box<crate::ToolRegistrationError>>> {
        let mut registry = base.clone();
        let conflicts = registry.extend(self.tools.iter().cloned());
        if conflicts.is_empty() {
            Ok(registry)
        } else {
            Err(conflicts)
        }
    }

    pub fn into_parts(self) -> (Vec<Arc<dyn Tool>>, GroupSubmissionHandle) {
        (self.tools, self.handle)
    }
}

impl std::fmt::Debug for GroupCallTools {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GroupCallTools")
            .field("tools", &self.names())
            .field("call_id", self.handle.binding().call_id())
            .finish()
    }
}

impl GroupSubmissionTool {
    fn parse<T: DeserializeOwned>(&self, input: &Value) -> Result<T, Fault> {
        if let Err(problem) = shape::check(&self.schema, input) {
            return Err(Fault {
                path: problem.path,
                problem: problem.problem,
            });
        }
        // The shape check mirrors the schema; serde's own message could echo values.
        serde_json::from_value(input.clone()).map_err(|_| Fault {
            path: "input".to_string(),
            problem: "does not match this tool's input schema".to_string(),
        })
    }

    fn evaluate(&self, input: &Value) -> Result<GroupProposedContent, Fault> {
        use GroupSubmissionToolName as Name;
        let shared = &self.shared;
        match (self.name, &shared.rules) {
            (Name::RequestFloor, CallRules::FloorBid) => {
                semantic::request_floor(self.parse(input)?)
            }
            (Name::PassTurn, CallRules::FloorBid | CallRules::Speak { .. }) => {
                semantic::pass_turn(self.parse(input)?)
            }
            (
                Name::PostMessage,
                CallRules::Speak {
                    max_chars,
                    mentionable,
                },
            ) => semantic::post_message(self.parse(input)?, *max_chars, mentionable),
            (Name::SubmitProposal, CallRules::Proposal { max_chars }) => {
                semantic::submit_proposal(self.parse(input)?, *max_chars)
            }
            (
                Name::SubmitReview,
                CallRules::Review {
                    eligible,
                    own_label,
                },
            ) => semantic::submit_review(self.parse(input)?, eligible, own_label.as_deref()),
            (Name::ProposeDecisions, CallRules::ListDecisions) => {
                semantic::propose_decisions(self.parse(input)?)
            }
            (
                Name::SubmitBallot,
                CallRules::Ballot {
                    ballot_revision,
                    decisions,
                },
            ) => semantic::submit_ballot(
                self.parse(input)?,
                &shared.binding.member_id,
                *ballot_revision,
                decisions,
            ),
            (Name::SubmitPlan, CallRules::Draft { resolved }) => {
                semantic::submit_plan(self.parse(input)?, resolved)
            }
            (
                Name::SubmitAudit,
                CallRules::Audit {
                    plan_version,
                    plan_sha256,
                    known,
                },
            ) => semantic::submit_audit(self.parse(input)?, *plan_version, plan_sha256, known),
            (Name::SubmitArbitration, CallRules::Arbitrate { open }) => {
                semantic::submit_arbitration(self.parse(input)?, open)
            }
            (Name::SubmitConvergence, CallRules::Converge) => {
                semantic::submit_convergence(self.parse(input)?)
            }
            // The factory pairs names with rules, so this is unreachable; fail closed.
            _ => Err(Fault {
                path: "input".to_string(),
                problem: "cannot be checked for this call".to_string(),
            }),
        }
    }

    fn refused(&self, refusal: Refusal) -> ToolError {
        let name = self.name;
        ToolError::Execution(match refusal {
            Refusal::AlreadySubmitted => format!(
                "{name} was refused: this call already has its submission, and it cannot be replaced. Do not call another submission tool."
            ),
            Refusal::Exhausted => format!(
                "{name} was refused: this call used all of its corrections, so it accepts no submission."
            ),
            Refusal::Closed => {
                format!("{name} was refused: this call is closed and accepts no submission.")
            }
            Refusal::Unavailable => {
                format!("{name} was refused: this call's submission slot is unavailable.")
            }
        })
    }
}

#[async_trait]
impl Tool for GroupSubmissionTool {
    fn name(&self) -> String {
        self.name.as_str().to_string()
    }

    fn description(&self) -> String {
        self.description.clone()
    }

    fn input_schema(&self) -> Value {
        self.schema.clone()
    }

    /// The schema is computed once at construction and never changes.
    fn input_schema_is_stable(&self) -> bool {
        true
    }

    /// Writes the call's slot; not read-only.
    fn is_read_only(&self) -> bool {
        false
    }

    /// Alternative tools share one slot and their order decides the result.
    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let name = self.name;
        if ctx.state.session_id() != self.shared.binding.fork_session_id {
            // Not counted and not stored: the rightful call keeps its slot.
            return Err(ToolError::Execution(format!(
                "{name} is bound to another member call and cannot be used from this session."
            )));
        }
        self.shared
            .ensure_open()
            .map_err(|refusal| self.refused(refusal))?;
        match self.evaluate(&input) {
            Ok(content) => {
                self.shared
                    .store(name, ctx.tool_call_id.clone(), content)
                    .map_err(|refusal| self.refused(refusal))?;
                Ok(ToolOutput::text(format!(
                    "{name} received in this call's private in-memory slot. It is not published or saved yet; \
                     the coordinator decides whether to accept it. Do not call another submission tool."
                )))
            }
            Err(fault) => {
                let outcome = self
                    .shared
                    .record_invalid()
                    .map_err(|refusal| self.refused(refusal))?;
                let next = match outcome {
                    InvalidOutcome::CorrectionsLeft(left) => format!(
                        "Fix only this and call a submission tool again; {left} correction(s) left."
                    ),
                    InvalidOutcome::NowExhausted => {
                        "No correction is left; this call accepts no further submission."
                            .to_string()
                    }
                };
                Err(ToolError::InvalidInput(format!(
                    "{name} was not accepted: `{}` {}. {next}",
                    fault.path, fault.problem
                )))
            }
        }
    }
}
