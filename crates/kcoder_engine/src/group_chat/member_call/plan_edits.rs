//! Apply local corrections to a pinned, independently reviewed draft. Only the
//! ordinary SubmitPlan tool can commit the resulting complete plan.
use kcoder_state::group_chat::GroupProjection;
use kcoder_types::group_chat::{CallStarted, GroupCallPurpose, GroupPhase, PhaseChangeReason};
use serde_json::{Value, json};

pub(super) struct PlanEdits {
    version: u32,
    base: Value,
}

impl PlanEdits {
    pub(super) fn for_call(input: &GroupProjection, start: &CallStarted) -> Option<Self> {
        if !matches!(start.purpose, GroupCallPurpose::Draft { .. }) {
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
        let coverage: Vec<_> = fact
            .decision_coverage
            .iter()
            .map(|entry| json!({"decision":entry.decision_id,"section":entry.section}))
            .collect();
        Some(Self {
            version: fact.version,
            base: json!({
                "markdown":fact.markdown, "conclusion":fact.conclusion, "actions":fact.actions, "decisionCoverage":coverage,
            }),
        })
    }

    pub(super) fn schema(&self) -> Value {
        json!({"type":"object","additionalProperties":false,"required":["baseVersion","edits"],"properties":{
            "baseVersion":{"type":"integer","enum":[self.version]},
            "edits":{"type":"array","minItems":1,"maxItems":48,"items":{"type":"object","additionalProperties":false,
                "required":["field","old","new"],"properties":{
                    "field":{"type":"string","description":"markdown, conclusion, or actions/N/step or actions/N/verification (zero-based N)"},
                    "old":{"type":"string","minLength":1,"description":"Exact, unique phrase in this field of the rejected draft"},
                    "new":{"type":"string","description":"Corrected text. Empty deletes old."}
                }
            }}
        }})
    }

    pub(super) fn apply(&self, input: &Value) -> Result<Value, &'static str> {
        if input["baseVersion"].as_u64() != Some(u64::from(self.version)) {
            return Err("Use the baseVersion specified by this call.");
        }
        let edits = input["edits"]
            .as_array()
            .filter(|e| (1..=48).contains(&e.len()))
            .ok_or("Supply between one and 48 targeted edits.")?;
        let mut plan = self.base.clone();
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
    fn edits_are_scoped_atomic_and_preserve_decision_coverage() {
        let prior = PlanEdits {
            version: 3,
            base: json!({"markdown":"check old","conclusion":"keep",
            "actions":[{"step":"old","verification":"one then two"}],"decisionCoverage":[{"decision":"D","section":"check"}]}),
        };
        let mut input = json!({"baseVersion":3,"edits":[{"field":"markdown","old":"old","new":"new"},
            {"field":"actions/0/verification","old":"two","new":"three"}]});
        let fixed = prior.apply(&input).unwrap();
        assert_eq!(fixed["actions"][0]["verification"], "one then three");
        assert_eq!(fixed["decisionCoverage"], prior.base["decisionCoverage"]);
        input["edits"][1]["old"] = "missing".into();
        assert!(prior.apply(&input).is_err());
        assert_eq!(prior.base["markdown"], "check old");
    }
}
