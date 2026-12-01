//! Plan versions and audits. Versions are immutable and numbered once, and the room's `plan`
//! field is the live one. The digest is an identity to compare; this does not recompute it.
use super::facts::{
    GroupPlanAuditFact, GroupPlanConversion, GroupPlanFact, GroupPlanFinalization, GroupPlanOrigin,
    GroupPlanVoid,
};
use super::room::{Fold, FoldProblem, RoomFacts, ensure};
use kcoder_types::group_chat::{
    AcceptedPlan, CallStarted, GroupPhase, PlanAction, PlanAudit, PlanAuditReport, PlanConverted,
    PlanDecisionCoverage, PlanEditedByUser, PlanFinalized, PlanVersion, PlanVoided,
};
use std::sync::Arc;

impl RoomFacts {
    /// The highest version ever used. A voided number is not free again.
    pub(super) fn latest_plan_version(&self) -> u32 {
        self.plans.keys().next_back().copied().unwrap_or(0)
    }

    fn ensure_new_version(&self, version: u32) -> Fold {
        ensure(
            version > self.latest_plan_version(),
            "plan version must increase",
        )
    }

    fn install_plan(&mut self, fact: GroupPlanFact) {
        self.room.plan = Some(PlanVersion {
            version: fact.version,
            sha256: fact.sha256.clone(),
            markdown: fact.markdown.to_string(),
            conclusion: fact.conclusion.to_string(),
            actions: fact.actions.to_vec(),
            audits: Vec::new(),
            edited_by_user_after_audit: fact.edited_by_user_after_audit,
        });
        self.plans.insert(fact.version, fact);
    }

    pub(super) fn plan_submitted(
        &mut self,
        sequence: u64,
        start: &CallStarted,
        plan: &AcceptedPlan,
    ) -> Fold {
        self.ensure_new_version(plan.version)?;
        ensure(
            plan.decision_coverage
                .iter()
                .all(|item| self.is_known_decision(&item.decision_id)),
            "plan coverage names an unknown decision",
        )?;
        self.install_plan(GroupPlanFact {
            sequence,
            version: plan.version,
            sha256: plan.sha256.clone(),
            markdown: plan.markdown.as_str().into(),
            decision_coverage: plan.decision_coverage.as_slice().into(),
            conclusion: plan.conclusion.as_str().into(),
            actions: plan.actions.as_slice().into(),
            origin: GroupPlanOrigin::Call {
                call_id: start.call_id.clone(),
                member_id: start.member_id.clone(),
            },
            audits: Vec::new(),
            edited_by_user_after_audit: false,
            voided: None,
            finalized: None,
        });
        Ok(())
    }

    /// The audit binds the exact live version and digest, so one written for an older
    /// version cannot land on a newer one.
    pub(super) fn plan_audited(
        &mut self,
        sequence: u64,
        start: &CallStarted,
        report: &PlanAuditReport,
    ) -> Fold {
        ensure(
            report
                .issues
                .iter()
                .filter_map(|issue| issue.decision_id.as_ref())
                .all(|id| self.is_known_decision(id)),
            "an audit issue names an unknown decision",
        )?;
        let plan = self
            .room
            .plan
            .as_mut()
            .ok_or(FoldProblem::Causal("there is no current plan to audit"))?;
        ensure(
            plan.version == report.plan_version && plan.sha256 == report.plan_sha256,
            "the audit does not name the current plan",
        )?;
        let audit = PlanAudit {
            call_id: start.call_id.clone(),
            member_id: start.member_id.clone(),
            report: report.clone(),
        };
        plan.audits.push(audit.clone());
        // This text has now been reviewed since the user last touched it.
        plan.edited_by_user_after_audit = false;
        if let Some(fact) = self.plans.get_mut(&report.plan_version) {
            fact.edited_by_user_after_audit = false;
            fact.audits.push(GroupPlanAuditFact {
                sequence,
                audit: Arc::new(audit),
            });
        }
        Ok(())
    }

    /// The new version starts with no audits. Those of the previous one stay on its fact.
    pub(super) fn plan_edited(&mut self, sequence: u64, edited: &PlanEditedByUser) -> Fold {
        self.ensure_new_version(edited.version)?;
        let previous = self
            .room
            .plan
            .as_ref()
            .filter(|plan| plan.version == edited.previous_version)
            .ok_or(FoldProblem::Causal(
                "the edit does not start from the current plan",
            ))?;
        let unreviewed = !previous.audits.is_empty() || previous.edited_by_user_after_audit;
        let previous_fact = self.plans.get(&edited.previous_version);
        let decision_coverage: Arc<[PlanDecisionCoverage]> =
            previous_fact.map_or_else(|| Arc::from([]), |fact| Arc::clone(&fact.decision_coverage));
        let conclusion: Arc<str> =
            previous_fact.map_or_else(|| Arc::from(""), |fact| Arc::clone(&fact.conclusion));
        let actions: Arc<[PlanAction]> =
            previous_fact.map_or_else(|| Arc::from([]), |fact| Arc::clone(&fact.actions));
        self.install_plan(GroupPlanFact {
            sequence,
            version: edited.version,
            sha256: edited.sha256.clone(),
            markdown: edited.markdown.as_str().into(),
            decision_coverage,
            conclusion,
            actions,
            origin: GroupPlanOrigin::User {
                previous_version: edited.previous_version,
            },
            audits: Vec::new(),
            edited_by_user_after_audit: unreviewed,
            voided: None,
            finalized: None,
        });
        Ok(())
    }

    pub(super) fn plan_voided(&mut self, sequence: u64, voided: &PlanVoided) -> Fold {
        ensure(
            self.room
                .plan
                .as_ref()
                .is_some_and(|plan| plan.version == voided.version),
            "the void does not name the current plan",
        )?;
        self.room.plan = None;
        if let Some(fact) = self.plans.get_mut(&voided.version) {
            fact.voided = Some(GroupPlanVoid {
                sequence,
                reason: voided.reason,
            });
        }
        Ok(())
    }

    /// The plan and the room become final in this one fold, so no replay can stop between
    /// a final plan and a room that still looks open. The room's terminal gate turns away
    /// everything after it, including a second finalization, and no call is cancelled here.
    pub(super) fn plan_finalized(&mut self, sequence: u64, finalized: &PlanFinalized) -> Fold {
        self.ensure_floor_released()?;
        let plan = self
            .room
            .plan
            .as_ref()
            .ok_or(FoldProblem::Causal("there is no current plan to finalize"))?;
        ensure(
            plan.version == finalized.version && plan.sha256 == finalized.sha256,
            "finalization does not name the current plan",
        )?;
        ensure(
            plan.edited_by_user_after_audit == finalized.edited_by_user_after_audit,
            "finalization misstates whether the text was edited after audit",
        )?;
        self.finalized_plan = Some(finalized.version);
        self.room.phase = GroupPhase::Finalized;
        if let Some(fact) = self.plans.get_mut(&finalized.version) {
            fact.finalized = Some(GroupPlanFinalization {
                sequence,
                edited_by_user_after_audit: finalized.edited_by_user_after_audit,
                baseline_changed: finalized.baseline_changed,
            });
        }
        Ok(())
    }

    /// Records that a task exists; it creates nothing. Allowed after closure.
    pub(super) fn plan_converted(&mut self, sequence: u64, converted: &PlanConverted) -> Fold {
        let plan = self
            .finalized_plan
            .filter(|version| *version == converted.plan_version)
            .and_then(|version| self.plans.get(&version))
            .ok_or(FoldProblem::Causal("only the finalized plan can convert"))?;
        ensure(
            plan.sha256 == converted.plan_sha256,
            "the conversion does not name the finalized digest",
        )?;
        ensure(
            !self.conversions.contains_key(&converted.client_request_id),
            "the conversion request is already recorded",
        )?;
        ensure(
            !self.converted_tasks.contains(&converted.task_thread_id),
            "the conversion task is already recorded",
        )?;
        self.converted_tasks
            .insert(converted.task_thread_id.clone());
        self.conversions.insert(
            converted.client_request_id.clone(),
            GroupPlanConversion {
                sequence,
                conversion: converted.clone(),
            },
        );
        Ok(())
    }
}
