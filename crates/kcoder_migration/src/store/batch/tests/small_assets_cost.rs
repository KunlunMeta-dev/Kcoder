use super::*;
use std::time::Instant;

#[test]
fn every_asset_checkpoint_is_byte_identical_to_full_serialization() {
    let root = tempfile::tempdir().unwrap();
    let (store, mut job, profile) =
        prepared_with_asset_count(root.path(), false, 24, Category::Skill);
    let provider = ProviderTarget::open(&profile).unwrap();
    let mcp = McpTarget::open(&profile).unwrap();
    let assets = AssetTarget::open(&profile).unwrap();
    let targets = BatchTargets {
        provider: &provider,
        mcp: &mcp,
        assets: &assets,
        history: None,
        credentials: None,
    };
    job.inventory.items.reverse();
    job.inventory.adapter_revision = "mixed \"fields\" и 汉字 []".into();
    let plan = job.batch.as_ref().unwrap().plan_id.clone().unwrap();
    let _lock = store.batch_write_lock().unwrap();
    store.save(&job).unwrap();
    let mut journal = journal::RunnerJournal::new(&store, &job.job_id, &plan, 24);
    for index in (0..24).chain((0..24).rev()) {
        let observed = journal.refresh().unwrap();
        let action = observed.batch.as_ref().unwrap().actions[index].clone();
        let undo = action.status == ItemStatus::Committed;
        let receipt = ItemCommitReceipt {
            item_id: action.item_ids[0].clone(),
            operation_id: action.action_id.clone(),
            target_id: "fixture".into(),
            target_revision: format!("checkpoint-{index}"),
            ownership_confirmed: true,
        };
        let next = journal
            .publish(
                index,
                if undo {
                    ItemStatus::RolledBack
                } else {
                    ItemStatus::Committed
                },
                undo.then(|| "fixture: \"nested\" 迁移".into()),
                (!undo).then_some((receipt, &action, &targets)),
            )
            .unwrap();
        let bytes = store.read_journal(&job.job_id).unwrap();
        assert_eq!(serde_json::to_vec(next).unwrap(), bytes);
        assert_eq!(next, &store.decode_job(&job.job_id, &bytes).unwrap());
    }
}

#[test]
fn another_writer_or_invalid_journal_cannot_be_hidden_by_the_worker() {
    let root = tempfile::tempdir().unwrap();
    let (store, job, profile) = prepared_with_asset_count(root.path(), false, 17, Category::Skill);
    let plan = job.batch.as_ref().unwrap().plan_id.as_deref().unwrap();
    let mut journal = journal::RunnerJournal::new(&store, &job.job_id, plan, 17);
    let other = MigrationStore::open_existing(&profile).unwrap();
    let mut current = {
        let _lock = store.batch_write_lock().unwrap();
        journal.refresh().unwrap();
        journal
            .publish(0, ItemStatus::Committing, None, None)
            .unwrap()
            .clone()
    };
    let prior = store.read_journal(&job.job_id).unwrap();
    current.created_at_ms ^= 1;
    {
        let _lock = other.batch_write_lock().unwrap();
        other.save(&current).unwrap();
    }
    {
        let _lock = store.batch_write_lock().unwrap();
        let updated = store.read_journal(&job.job_id).unwrap();
        assert_eq!(updated.len(), prior.len());
        assert_ne!(updated, prior);
        assert_eq!(journal.refresh().unwrap(), &current);
        let changed = journal
            .publish(1, ItemStatus::Failed, Some("fixture".into()), None)
            .unwrap();
        assert_eq!(changed.created_at_ms, current.created_at_ms);
        assert_eq!(
            store.read_journal(&job.job_id).unwrap(),
            serde_json::to_vec(changed).unwrap()
        );
    }
    {
        let _lock = other.batch_write_lock().unwrap();
        other.publish_journal(&job.job_id, b"{").unwrap();
    }
    let _lock = store.batch_write_lock().unwrap();
    assert!(journal.refresh().is_err());
    assert_eq!(store.read_journal(&job.job_id).unwrap(), b"{");
}

#[test]
fn an_inflight_receipt_cannot_move_to_a_reordered_or_retargeted_action() {
    let root = tempfile::tempdir().unwrap();
    let (store, job, profile) = prepared_with_asset_count(root.path(), false, 17, Category::Skill);
    let plan = job.batch.as_ref().unwrap().plan_id.as_deref().unwrap();
    let other = MigrationStore::open_existing(&profile).unwrap();
    for case in ["position", "item", "plan"] {
        let mut journal = journal::RunnerJournal::new(&store, &job.job_id, plan, 17);
        let mut changed = {
            let _lock = store.batch_write_lock().unwrap();
            store.save(&job).unwrap();
            journal.refresh().unwrap();
            journal
                .publish(0, ItemStatus::Committing, None, None)
                .unwrap()
                .clone()
        };
        let actions = &mut changed.batch.as_mut().unwrap().actions;
        match case {
            "position" => actions.swap(0, 1),
            "item" => actions[0].item_ids = actions[1].item_ids.clone(),
            _ => actions[0].action = actions[1].action.clone(),
        }
        {
            let _lock = other.batch_write_lock().unwrap();
            other.save(&changed).unwrap();
        }
        let _lock = store.batch_write_lock().unwrap();
        assert_eq!(
            journal.refresh().unwrap_err().to_string(),
            "migration_revision_conflict"
        );
        assert_eq!(store.load(&job.job_id).unwrap(), changed);
    }
}

#[test]
#[ignore = "isolated batch migration cost measurement with synthetic skills"]
fn measure_small_skill_import_and_undo() {
    let count = std::env::var("KCODER_TEST_SKILL_COUNT")
        .map(|value| value.parse::<usize>().unwrap())
        .unwrap_or(128);
    assert!((1..=1024).contains(&count));
    let root = tempfile::tempdir().unwrap();
    let start = Instant::now();
    let (store, job, profile) =
        prepared_with_asset_count(root.path(), false, count, Category::Skill);
    let prepared = start.elapsed();
    let start = Instant::now();
    let imported = targets_run(&profile, &store, &job, "import", false).unwrap();
    let apply = start.elapsed();
    assert_eq!(imported.status, JobStatus::Completed);
    assert_eq!(imported.receipts.len(), count);
    assert_eq!(store.read(&job.job_id).unwrap(), imported);
    let start = Instant::now();
    let undone = targets_run(&profile, &store, &imported, "undo", true).unwrap();
    let undo = start.elapsed();
    assert_eq!(undone.status, JobStatus::RolledBack);
    assert_eq!(store.read(&job.job_id).unwrap(), undone);
    for index in 0..count {
        let key = format!("note-{index:04}");
        assert!(
            root.path()
                .join("source")
                .join(&key)
                .join("SKILL.md")
                .is_file()
        );
        assert!(!profile.join("skills").join(key).exists());
    }
    eprintln!(
        "count={count} prepare_ms={} apply_ms={} undo_ms={}",
        prepared.as_millis(),
        apply.as_millis(),
        undo.as_millis()
    );
}
