fn metadata_journal_patch(engine: &QueryEngine, mut patch: Value) -> ThreadMetadataUpdateParams {
    patch["threadId"] = json!(engine.session_id());
    serde_json::from_value(patch).unwrap()
}

fn migration_metadata_engine(
    workspace: &Path,
) -> (
    QueryEngine,
    kcoder_state::historical_undo::HistoricalUndoLease,
) {
    let engine = catalog_list_test_engine(workspace);
    engine
        .state
        .set_short_id_registry(&workspace.join("session-ids"));
    engine.state.start_new_session().unwrap();
    let id = engine.session_id();
    let history = workspace.join(format!("{id}.jsonl"));
    engine.state.with_deferred_history_path(history.clone());
    let lease = kcoder_state::historical_undo::HistoricalUndoLease::try_acquire(
        &history,
        &engine.client_storage_root(),
        &id,
    )
    .unwrap();
    (engine, lease)
}

fn with_peer_client_metadata_write(engine: &QueryEngine, action: impl FnOnce() -> Result<()>) {
    use kcoder_state::history_index::journal::{JournalDomain, JournalFence};
    let root = engine.client_storage_root();
    let held = JournalFence::try_acquire(&root, JournalDomain::ClientMetadata).unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(120));
        drop(held);
    });
    let result = action();
    release.join().unwrap();
    result.unwrap();
}

#[test]
fn migration_metadata_creation_waits_for_a_peer_without_replaying_the_write() {
    let workspace = kcoder_config::create_private_temp_dir("migration-creation-lock").unwrap();
    let (engine, lease) = migration_metadata_engine(workspace.path());
    let id = engine.session_id();
    with_peer_client_metadata_write(&engine, || {
        record_historical_thread_creation_configuration(
            &engine,
            kcoder_config::PermissionMode::Ask,
            None,
            &lease,
        )
    });
    let metadata = read_thread_metadata(&engine, &id).unwrap().unwrap();
    assert_eq!(metadata.revision, 1);
    assert_eq!(
        recorded_thread_permission_mode_at_creation(&engine, &id).unwrap(),
        Some(kcoder_config::PermissionMode::Ask)
    );
}

#[test]
fn migration_metadata_title_waits_for_a_peer_and_keeps_creation_policy() {
    let workspace = kcoder_config::create_private_temp_dir("migration-title-lock").unwrap();
    let (engine, lease) = migration_metadata_engine(workspace.path());
    let id = engine.session_id();
    record_historical_thread_creation_configuration(
        &engine,
        kcoder_config::PermissionMode::Ask,
        None,
        &lease,
    )
    .unwrap();
    with_peer_client_metadata_write(&engine, || {
        update_historical_thread_metadata(
            &engine,
            metadata_journal_patch(&engine, json!({"title":"owned historical title"})),
            &lease,
        )
        .map(|_| ())
    });
    let metadata = read_thread_metadata(&engine, &id).unwrap().unwrap();
    assert_eq!(metadata.revision, 2);
    assert_eq!(
        metadata.fields.get("title"),
        Some(&Some("owned historical title".into()))
    );
    assert_eq!(
        recorded_thread_permission_mode_at_creation(&engine, &id).unwrap(),
        Some(kcoder_config::PermissionMode::Ask)
    );
}

// Legacy fixture setup uses the same guarded writer without changing its call sites.
fn write_test_thread_metadata(directory: &Path, metadata: &ThreadClientMetadata) -> Result<()> {
    use kcoder_state::history_index::journal::{JournalDomain, JournalFence};
    let root = directory
        .parent()
        .context("metadata fixture directory has no parent")?;
    let mut fence = JournalFence::try_acquire(root, JournalDomain::ClientMetadata)?;
    super::write_thread_metadata(directory, metadata, &mut fence)
}

#[test]
fn migration_metadata_rejects_a_foreign_lease_without_writing() {
    let workspace = kcoder_config::create_private_temp_dir("migration-foreign-lock").unwrap();
    let (engine, _ours) = migration_metadata_engine(workspace.path());
    let (_peer, foreign) = migration_metadata_engine(workspace.path());
    let id = engine.session_id();
    assert!(
        record_historical_thread_creation_configuration(
            &engine,
            kcoder_config::PermissionMode::Ask,
            None,
            &foreign,
        )
        .is_err()
    );
    assert!(
        update_historical_thread_metadata(
            &engine,
            metadata_journal_patch(&engine, json!({"title":"not ours"})),
            &foreign,
        )
        .is_err()
    );
    assert!(read_thread_metadata(&engine, &id).unwrap().is_none());
}

#[test]
fn migration_metadata_persistent_contention_does_not_bypass_the_writer() {
    use kcoder_state::history_index::journal::{JournalDomain, JournalFence};
    let workspace = kcoder_config::create_private_temp_dir("migration-busy-lock").unwrap();
    let (engine, lease) = migration_metadata_engine(workspace.path());
    let id = engine.session_id();
    let root = engine.client_storage_root();
    let held = JournalFence::try_acquire(&root, JournalDomain::ClientMetadata).unwrap();
    let error = record_historical_thread_creation_configuration(
        &engine,
        kcoder_config::PermissionMode::Ask,
        None,
        &lease,
    )
    .unwrap_err();
    assert!(error.to_string().contains("journal mutation fence is busy"));
    assert!(read_thread_metadata(&engine, &id).unwrap().is_none());
    assert!(JournalFence::try_acquire(&root, JournalDomain::ClientMetadata).is_err());
    drop(held);
    record_historical_thread_creation_configuration(
        &engine,
        kcoder_config::PermissionMode::Ask,
        None,
        &lease,
    )
    .unwrap();
    assert_eq!(
        read_thread_metadata(&engine, &id)
            .unwrap()
            .unwrap()
            .revision,
        1
    );
}

#[test]
fn client_metadata_journal_invalidates_changes_but_not_noops() {
    use kcoder_state::history_index::journal::{JournalDomain, JournalFence, changes_since};
    let workspace = tempfile::tempdir().unwrap();
    let engine = catalog_list_test_engine(workspace.path());
    update_thread_metadata(
        &engine,
        metadata_journal_patch(&engine, json!({"title":"original"})),
        &HashSet::new(),
        true,
    )
    .unwrap();
    let root = engine.client_storage_root();
    let mut fence = JournalFence::try_acquire(&root, JournalDomain::ClientMetadata).unwrap();
    let mut watermark = fence.activate().unwrap();
    drop(fence);
    for patch in [
        json!({"title":"renamed"}),
        json!({"model":"fixture-model"}),
        json!({"archivedAt":"2026-09-12T00:00:00Z"}),
        json!({"parent":null}),
    ] {
        let before = read_thread_metadata(&engine, &engine.session_id())
            .unwrap()
            .unwrap();
        update_thread_metadata(
            &engine,
            metadata_journal_patch(&engine, patch.clone()),
            &HashSet::new(),
            true,
        )
        .unwrap();
        let changes = changes_since(&root, JournalDomain::ClientMetadata, &watermark, 10)
            .unwrap()
            .unwrap();
        assert_eq!(changes.session_ids, vec![engine.session_id()], "{patch}");
        assert_ne!(changes.watermark, watermark);
        watermark = changes.watermark;
        let committed = read_thread_metadata(&engine, &engine.session_id())
            .unwrap()
            .unwrap();
        assert_eq!(committed.revision, before.revision + 1);
        update_thread_metadata(
            &engine,
            metadata_journal_patch(&engine, patch),
            &HashSet::new(),
            true,
        )
        .unwrap();
        let unchanged = changes_since(&root, JournalDomain::ClientMetadata, &watermark, 10)
            .unwrap()
            .unwrap();
        assert!(unchanged.session_ids.is_empty());
        assert_eq!(unchanged.watermark, watermark);
        assert_eq!(
            read_thread_metadata(&engine, &engine.session_id())
                .unwrap()
                .unwrap()
                .revision,
            committed.revision
        );
        assert!(JournalFence::try_acquire(&root, JournalDomain::ClientMetadata).is_ok());
    }
}

#[test]
fn client_metadata_journal_fence_precedes_metadata_read() {
    use kcoder_state::history_index::journal::{JournalDomain, JournalFence};
    let workspace = tempfile::tempdir().unwrap();
    let engine = catalog_list_test_engine(workspace.path());
    let directory = ensure_thread_metadata_directory(&engine, &engine.session_id()).unwrap();
    let fence =
        JournalFence::try_acquire(&engine.client_storage_root(), JournalDomain::ClientMetadata)
            .unwrap();
    std::fs::write(directory.join(THREAD_METADATA_FILE), b"{malformed").unwrap();
    let error = update_thread_metadata(
        &engine,
        metadata_journal_patch(&engine, json!({"title":"must not write"})),
        &HashSet::new(),
        true,
    )
    .unwrap_err();
    assert!(
        format!("{error:#}").contains("journal mutation fence is busy"),
        "metadata must not be read before acquiring its domain fence: {error:#}"
    );
    assert_eq!(
        std::fs::read(directory.join(THREAD_METADATA_FILE)).unwrap(),
        b"{malformed"
    );
    drop(fence);
}

#[test]
fn client_metadata_journal_missing_token_keeps_untracked_compatibility() {
    let workspace = tempfile::tempdir().unwrap();
    let engine = catalog_list_test_engine(workspace.path());
    update_thread_metadata(
        &engine,
        metadata_journal_patch(&engine, json!({"title":"untracked"})),
        &HashSet::new(),
        true,
    )
    .unwrap();
    let metadata = read_thread_metadata(&engine, &engine.session_id())
        .unwrap()
        .unwrap();
    assert_eq!(
        metadata.fields.get("title"),
        Some(&Some("untracked".into()))
    );
    assert_eq!(metadata.revision, 1);
    assert!(
        !engine
            .client_storage_root()
            .join(".kcoder-client-metadata-tracking.json")
            .exists()
    );
}

#[test]
fn thread_metadata_workspace_comparison_is_form_insensitive() {
    let workspace = tempfile::tempdir().unwrap();
    let engine = catalog_list_test_engine(workspace.path());
    let thread_id = engine.session_id().clone();
    let storage = super::ensure_thread_metadata_directory(&engine, &thread_id).unwrap();
    // Older builds stamped the workspace in a non-canonical form (the Windows
    // verbatim-prefix migration produced exactly this class of drift); a plain
    // string comparison then rejected every legacy thread as foreign.
    let stale_form = format!("{}/.", workspace.path().display());
    let metadata = ThreadClientMetadata {
        version: 1,
        revision: 1,
        thread_id: thread_id.clone(),
        workspace: stale_form.clone(),
        fields: BTreeMap::new(),
        updated_at: "0".to_string(),
    };
    write_test_thread_metadata(&storage, &metadata).unwrap();
    let read = read_thread_metadata(&engine, &thread_id)
        .expect("a stale workspace form must be accepted")
        .expect("metadata exists");
    assert_eq!(read.workspace, stale_form);
}
