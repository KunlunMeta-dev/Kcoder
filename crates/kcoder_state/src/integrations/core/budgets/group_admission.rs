//! Reserve a group model call under its original Native task receipt.
use super::*;

impl NativeBudgetStore {
    /// The caller must recheck Native authority and the call before dispatching
    /// the returned reservation. A reservation never authorizes inference.
    pub fn reserve_original_group_model(
        &self,
        slot: &NativeBudgetRequest,
        binding: &NativeBudgetTaskBinding,
        model: &NativeBudgetRequest,
        policies: &[NativeBudgetPolicy],
        now_ms: u64,
    ) -> Result<BudgetReservationResult> {
        ensure!(
            slot.unit == BudgetUnit::TaskSlot
                && slot.task.actor == BudgetActor::GroupMember
                && model.unit == BudgetUnit::ModelCall
                && model.task.actor == BudgetActor::GroupMember,
            "BUDGET_GROUP_ORIGINAL_PARENT_REQUIRED"
        );
        label(&slot.reservation_id)?;
        label(&model.reservation_id)?;
        self.mutate(|ledger| {
            if !ledger.reservations.contains_key(&slot.reservation_id)
                || !ledger.reservations.contains_key(&model.reservation_id)
            {
                ledger.install_policies(policies)?;
            }
            // Policy publication survives a denied allocation, just as separate
            // reserve operations do. Neither reservation escapes a failed batch.
            let published = ledger.clone();
            let admission = (|| {
                let reserved = ledger.reserve(slot, policies, now_ms)?;
                if reserved.receipt().phase == BudgetPhase::Reserved {
                    ensure!(
                        matches!(
                            ledger.dispatch(
                                &slot.reservation_id,
                                reserved.receipt().revision,
                                policies,
                                now_ms
                            )?,
                            BudgetDispatchResult::Fresh(_)
                        ),
                        "BUDGET_ORIGINAL_PARENT_ALREADY_DISPATCHED"
                    );
                }
                let parent = parents::unique(ledger, &slot.principal, binding)?
                    .context("BUDGET_ORIGINAL_TASK_SLOT_REQUIRED")?;
                ensure!(
                    parent.reservation_id == slot.reservation_id
                        && binding.matches_group_receipt(&parent)
                        && model.task.parent_reservation_id.as_deref()
                            == Some(parent.reservation_id.as_str())
                        && model.task.root_operation_id == parent.task.root_operation_id
                        && model.task.root_task == parent.task.root_task
                        && RequestRecord::from(model).matches_native_principal(&slot.principal),
                    "BUDGET_ORIGINAL_PARENT_MISMATCH"
                );
                ledger.reserve(model, policies, now_ms)
            })();
            if admission.is_err() {
                *ledger = published;
            }
            Ok(admission)
        })?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_types::integrations::core::{
        IntegrationEntityKind, IntegrationEntityRef, IntegrationNullable,
    };

    fn fixture() -> (
        tempfile::TempDir,
        NativeBudgetStore,
        NativeBudgetPolicy,
        NativeBudgetRequest,
        NativeBudgetTaskBinding,
        NativeBudgetRequest,
    ) {
        let temp = tempfile::tempdir().unwrap();
        let scope = IntegrationScope {
            account_id: "group-owner".into(),
            target_id: "native-target".into(),
            workspace_id: IntegrationNullable::Null,
            identity_generation: "generation-1".into(),
            target_revision: "config-1".into(),
            organization_id: None,
        };
        let parent = PrivateDirectory::open_existing(temp.path())
            .unwrap()
            .create_private_child(OsStr::new("native-owner"))
            .unwrap();
        let store = NativeBudgetStore::create_in(&parent, OsStr::new("budgets"), &scope).unwrap();
        let principal =
            NativeBudgetPrincipal::from_native_facts("group-owner".into(), None, None, None)
                .unwrap();
        let task = IntegrationEntityRef {
            kind: IntegrationEntityKind::Task,
            id: "original-group-call".into(),
            revision: Some("a".repeat(64)),
        };
        let binding = NativeBudgetTaskBinding::from_authoritative_receipt(
            "original-operation".into(),
            task.clone(),
            "group-start-1".into(),
            "a".repeat(64),
        )
        .unwrap();
        let slot = NativeBudgetRequest {
            reservation_id: "original-slot".into(),
            operation_id: "original-operation".into(),
            principal: principal.clone(),
            unit: BudgetUnit::TaskSlot,
            task: BudgetTaskLink {
                root_operation_id: "original-operation".into(),
                root_task: Some(task),
                actor: BudgetActor::GroupMember,
                actor_attempt_id: "group-start-1".into(),
                parent_reservation_id: None,
            },
            estimate: BudgetCharge::zero(),
        };
        let model = NativeBudgetRequest {
            reservation_id: "original-model".into(),
            operation_id: "original-request".into(),
            principal,
            unit: BudgetUnit::ModelCall,
            task: BudgetTaskLink {
                actor_attempt_id: "original-request".into(),
                parent_reservation_id: Some(slot.reservation_id.clone()),
                ..slot.task.clone()
            },
            estimate: BudgetCharge {
                tokens: 10,
                model_calls: 1,
                run_millis: 10,
                cost_micros: None,
            },
        };
        let policy = NativeBudgetPolicy::from_native_config(NativeBudgetPolicyDefinition {
            id: "unlimited-room".into(),
            version: 1,
            revision: "unlimited-1".into(),
            scope: BudgetScope::Account("group-owner".into()),
            window: BudgetWindow {
                id: "room-lifetime".into(),
                starts_at_ms: 0,
                ends_at_ms: u64::MAX,
            },
            limits: BudgetLimits::default(),
            currency: None,
        })
        .unwrap();
        store
            .install_policies(std::slice::from_ref(&policy))
            .unwrap();
        (temp, store, policy, slot, binding, model)
    }

    #[test]
    fn warm_group_reservation_has_one_commit_and_still_requires_fresh_dispatch() {
        let (_temp, store, policy, slot, binding, model) = fixture();
        let before = MUTATION_WRITES.with(|count| count.get());
        let result = store
            .reserve_original_group_model(&slot, &binding, &model, &[policy], 1)
            .unwrap();
        let writes = MUTATION_WRITES.with(|count| count.get()) - before;
        assert_eq!(result.receipt().phase, BudgetPhase::Reserved);
        assert_eq!(
            store
                .read_reservation(&slot.reservation_id)
                .unwrap()
                .unwrap()
                .phase,
            BudgetPhase::Dispatched
        );
        assert_eq!(
            writes, 1,
            "one original admission must not rewrite the same ledger repeatedly"
        );
    }

    #[test]
    fn a_changed_group_receipt_cannot_reserve_a_model() {
        let (_temp, store, policy, slot, _binding, model) = fixture();
        let binding = NativeBudgetTaskBinding::from_authoritative_receipt(
            "original-operation".into(),
            slot.task.root_task.clone().unwrap(),
            "group-start-1".into(),
            "b".repeat(64),
        )
        .unwrap();
        assert!(
            store
                .reserve_original_group_model(&slot, &binding, &model, &[policy], 1)
                .is_err()
        );
        assert!(
            store
                .read_reservation(&model.reservation_id)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_denied_allocation_still_publishes_the_native_policy_without_partial_reservations() {
        let (_temp, store, _policy, slot, binding, model) = fixture();
        let stricter = NativeBudgetPolicy::from_native_config(NativeBudgetPolicyDefinition {
            id: "unlimited-room".into(),
            version: 2,
            revision: "closed-2".into(),
            scope: BudgetScope::Account("group-owner".into()),
            window: BudgetWindow {
                id: "room-lifetime".into(),
                starts_at_ms: 0,
                ends_at_ms: u64::MAX,
            },
            limits: BudgetLimits {
                tokens: Some(0),
                ..Default::default()
            },
            currency: None,
        })
        .unwrap();
        assert!(
            store
                .reserve_original_group_model(
                    &slot,
                    &binding,
                    &model,
                    std::slice::from_ref(&stricter),
                    1
                )
                .is_err()
        );
        assert!(store.observe_policy(&stricter).unwrap().is_some());
        assert!(
            store
                .read_reservation(&slot.reservation_id)
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .read_reservation(&model.reservation_id)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn repeating_the_original_request_cannot_create_or_dispatch_another_model_call() {
        let (temp, store, policy, slot, binding, model) = fixture();
        let first = store
            .reserve_original_group_model(&slot, &binding, &model, std::slice::from_ref(&policy), 1)
            .unwrap();
        let path = temp.path().join("native-owner/budgets/ledger.json");
        let original = std::fs::read(&path).unwrap();
        let before = MUTATION_WRITES.with(|count| count.get());
        let repeated = store
            .reserve_original_group_model(&slot, &binding, &model, &[policy], 2)
            .unwrap();
        assert!(!matches!(repeated, BudgetReservationResult::Created(_)));
        assert_eq!(repeated.receipt(), first.receipt());
        assert_eq!(repeated.receipt().phase, BudgetPhase::Reserved);
        assert_eq!(MUTATION_WRITES.with(|count| count.get()), before);
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[test]
    fn a_different_principal_cannot_use_the_original_group_slot() {
        let (_temp, store, policy, slot, binding, mut model) = fixture();
        model.principal =
            NativeBudgetPrincipal::from_native_facts("another-owner".into(), None, None, None)
                .unwrap();
        assert!(
            store
                .reserve_original_group_model(&slot, &binding, &model, &[policy], 1)
                .is_err()
        );
        assert!(
            store
                .read_reservation(&slot.reservation_id)
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .read_reservation(&model.reservation_id)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_corrupt_owner_cannot_write_a_group_reservation() {
        let (temp, store, policy, slot, binding, model) = fixture();
        let directory = temp.path().join("native-owner/budgets");
        let original = std::fs::read(directory.join("ledger.json")).unwrap();
        std::fs::write(directory.join("owner.json"), b"{}").unwrap();
        let before = MUTATION_WRITES.with(|count| count.get());
        assert!(
            store
                .reserve_original_group_model(&slot, &binding, &model, &[policy], 1)
                .is_err()
        );
        assert_eq!(MUTATION_WRITES.with(|count| count.get()), before);
        assert_eq!(
            std::fs::read(directory.join("ledger.json")).unwrap(),
            original
        );
    }
}
