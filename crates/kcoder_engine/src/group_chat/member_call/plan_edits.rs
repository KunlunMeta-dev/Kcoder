//! Apply local corrections to a pinned, independently reviewed draft. Only the
//! ordinary SubmitPlan tool can commit the resulting complete plan.
use kcoder_state::group_chat::GroupProjection;
use kcoder_types::ToolDefinition;
use kcoder_types::group_chat::{CallStarted, GroupCallPurpose, GroupPhase, PhaseChangeReason};
use serde_json::{Value, json};

pub(super) struct PlanEdits {
    version: u32,
    base: Value,
}

impl PlanEdits {
    pub(super) fn for_call(input: &GroupProjection, start: &CallStarted) -> Option<Self> {
        // A retry must not force the author through the same failed edit format.
        if start.retry_of.is_some() || !matches!(start.purpose, GroupCallPurpose::Draft { .. }) {
            return None;
        }
        let change = input.phase_history().last()?;
        if change.snapshot.phase != GroupPhase::Drafting
            || change.snapshot.phase_generation != start.snapshot.phase_generation
        {
            return None;
        }
        let fact = match (change.from, change.reason) {
            (GroupPhase::Auditing, PhaseChangeReason::PlanReturned) => {
                super::super::context::returned_plan(input, change)?
            }
            (
                GroupPhase::AwaitingFinal,
                PhaseChangeReason::Completed | PhaseChangeReason::UserAdvanced,
            ) => {
                if change.reason == PhaseChangeReason::Completed
                    && super::super::context::use_fresh_outline(input, true)
                {
                    return None;
                }
                let previous = input.room()?.plan.as_ref()?;
                input
                    .plan_version(previous.version)
                    .filter(|fact| fact.sha256 == previous.sha256)?
            }
            _ => return None,
        };
        if fact.edited_by_user_after_audit
            || !fact.audits.iter().any(|audit| !audit.audit.report.faithful)
        {
            return None;
        }
        let coverage = super::super::context::submission_coverage(fact);
        Some(Self {
            version: fact.version,
            base: json!({
                "markdown":fact.markdown, "conclusion":fact.conclusion, "actions":fact.actions, "decisionCoverage":coverage,
            }),
        })
    }

    pub(super) fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "SubmitPlan".into(),
            description: format!(
                "Revise the pinned plan in one call using baseVersion={} and edits. Each edit contains field, old and new. Copy old exactly from that field, once. Use an empty new string for deletion. The host preserves decision coverage and applies the edits atomically before a fresh audit. Do not send a full plan in edit mode.",
                self.version
            ),
            input_schema: self.schema(),
        }
    }

    pub(super) fn schema(&self) -> Value {
        let mut schema = json!({"type":"object","additionalProperties":false,"required":["baseVersion","edits"],"properties":{
            "baseVersion":{"type":"integer","enum":[self.version]},
            "edits":{"type":"array","minItems":1,"maxItems":48,"items":{"type":"object","additionalProperties":false,
                "required":["field","old","new"],"properties":{
                    "field":{"type":"string","description":"markdown, conclusion, or actions/N/step or actions/N/verification (zero-based N)"},
                    "old":{"type":"string","minLength":1,"description":"Exact, unique phrase in this field of the rejected draft"},
                    "new":{"type":"string","description":"Corrected text. Empty deletes old."}
                }
            }}
        }});
        if self.has_actions() {
            schema["properties"]["clearActions"] = json!({
                "type":"boolean",
                "description":"Set true only to remove all unrequested execution steps. Use edits: [] if this is the only correction. Omit to preserve the list."
            });
            schema["properties"]["edits"]["minItems"] = json!(0);
            schema["properties"]["edits"]["description"] = json!(
                "Provide at least one replacement unless clearActions is true. Never leave a step or verification blank."
            );
        }
        schema
    }

    fn has_actions(&self) -> bool {
        self.base["actions"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
    }

    pub(super) fn apply(&self, input: &Value) -> Result<Value, &'static str> {
        if input.as_object().is_some_and(|fields| {
            fields
                .keys()
                .any(|field| !matches!(field.as_str(), "baseVersion" | "edits" | "clearActions"))
        }) {
            return Err(
                "Edit mode accepts baseVersion and edits only, plus clearActions if offered. Do not mix full-plan fields with edits.",
            );
        }
        if input["baseVersion"].as_u64() != Some(u64::from(self.version)) {
            return Err("Use the baseVersion specified by this call.");
        }
        let clear = match input.get("clearActions") {
            None => false,
            Some(Value::Bool(clear)) if self.has_actions() => *clear,
            _ => return Err("Only use clearActions with a boolean and an existing action list."),
        };
        let edits = input["edits"]
            .as_array()
            .filter(|e| e.len() <= 48 && (clear || !e.is_empty()))
            .ok_or("Supply one to 48 edits, or an empty array only when clearing actions.")?;
        let mut plan = self.base.clone();
        // Resolve edits against the replacement, so conflicting action edits fail atomically.
        if clear {
            plan["actions"] = json!([]);
        }
        for edit in edits {
            let field = edit["field"].as_str().ok_or("Missing edit field.")?;
            let target = match field.split('/').collect::<Vec<_>>().as_slice() {
                ["markdown" | "conclusion"] => plan.get_mut(field),
                ["actions", index, key @ ("step" | "verification")] => index.parse::<usize>().ok()
                    .and_then(|i| plan["actions"].get_mut(i)).and_then(|action| action.get_mut(*key)),
                _ => None,
            }.ok_or("Select markdown, conclusion, or an existing actions/N/step or actions/N/verification field.")?;
            let old = edit["old"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Missing original text.")?;
            let new = edit["new"].as_str().ok_or("Missing replacement text.")?;
            let text = target.as_str().ok_or("The selected field must be text.")?;
            if old == new || text.match_indices(old).take(2).count() != 1 {
                return Err(
                    "An edit did not match exactly once or made no change. Copy its exact original text from the selected field, include enough context to make it unique, then resubmit all edits.",
                );
            }
            *target = Value::String(text.replacen(old, new, 1));
        }
        Ok(plan)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_review_can_remove_unrequested_work_without_replacing_the_decision() {
        let prior = PlanEdits {
            version: 2,
            base: json!({"markdown":"evidence","conclusion":"keep",
                "decisionCoverage":[{"decision":"D","section":"evidence"}],
                "actions":[{"step":"external check","verification":"visit"}]}),
        };
        let mut patch = json!({"baseVersion":2,"edits":[]});
        assert!(prior.apply(&patch).is_err());
        assert_eq!(
            prior.schema()["properties"]["clearActions"]["type"],
            "boolean"
        );
        patch["clearActions"] = json!(true);
        let fixed = prior.apply(&patch).unwrap();
        let mut expected = prior.base.clone();
        expected["actions"] = json!([]);
        assert_eq!(fixed, expected);
        let empty = PlanEdits {
            version: 2,
            base: fixed,
        };
        assert!(empty.schema()["properties"].get("clearActions").is_none());
        assert!(empty.apply(&patch).is_err());
        patch["edits"] = json!([{"field":"markdown","old":"evidence","new":"proof"}]);
        assert_eq!(prior.apply(&patch).unwrap()["markdown"], "proof");
        patch["clearActions"] = json!("true");
        assert!(prior.apply(&patch).is_err());
        patch["clearActions"] = json!(true);
        patch["edits"] = json!([{"field":"actions/0/step","old":"external check","new":"call"}]);
        assert!(prior.apply(&patch).is_err());
        assert_eq!(prior.base["actions"][0]["step"], "external check");
    }

    #[test]
    fn edits_are_scoped_atomic_and_preserve_decision_coverage() {
        let prior = PlanEdits {
            version: 3,
            base: json!({"markdown":"check old","conclusion":"keep",
            "actions":[{"step":"old","verification":"one then two"}],"decisionCoverage":[{"decision":"D","section":"check"}]}),
        };
        let mut input = json!({"baseVersion":3,"edits":[{"field":"markdown","old":"old","new":"new"},
            {"field":"actions/0/verification","old":"two","new":"three"}]});
        let offered = prior.definition();
        assert_eq!(offered.name, "SubmitPlan");
        assert!(offered.description.contains("baseVersion=3"));
        assert_eq!(
            offered.input_schema["required"],
            json!(["baseVersion", "edits"])
        );
        assert!(offered.input_schema["properties"].get("markdown").is_none());
        let mut mixed = input.clone();
        mixed["markdown"] = json!("competing complete submission");
        assert!(prior.apply(&mixed).is_err());
        let fixed = prior.apply(&input).unwrap();
        assert_eq!(fixed["actions"][0]["verification"], "one then three");
        assert_eq!(fixed["decisionCoverage"], prior.base["decisionCoverage"]);
        input["edits"][1]["old"] = "missing".into();
        assert!(prior.apply(&input).is_err());
        assert_eq!(prior.base["markdown"], "check old");
    }
}
