use super::*;
use crate::peer_agent_history::{PeerHistoryAccess, PeerMessageAuthorization};
use crate::{AppState, AppStateLifecycleIdentity, Message};
use kcoder_types::TurnAttemptIdentity;

struct OwnedTarget;
#[async_trait::async_trait]
impl PeerMessageAuthorization for OwnedTarget {
    async fn check_current(
        &self,
        _: PeerHistoryAccess,
        state: &AppState,
        owner: &AppStateLifecycleIdentity,
        record: &CrossSessionMessageRecord,
    ) -> Result<()> {
        ensure!(
            owner.try_matches(state) == Some(true)
                && state.session_id() == record.intent.target_thread_id
                && record.source == source(),
            "fixture owner changed"
        );
        Ok(())
    }
}

async fn applied(
    store: &CrossSessionMessageStore,
    root: &std::path::Path,
    id: &str,
    tracked: bool,
) -> Result<(AgentMessageReceipt, String)> {
    let state = AppState::new(root);
    state.with_deferred_history_path(root.join(format!("{}.jsonl", state.session_id())));
    state.add_message(Message::user_text("Original target"));
    state.flush_history().await?;
    let mut request = intent(id);
    request.target_thread_id = state.session_id();
    request.response = tracked.then_some(PeerResponseRequest::Final);
    let queued = store.enqueue(&source(), request.clone(), store.revision()?)?;
    assert_eq!(
        queued.response,
        tracked.then_some(AgentMessageResponse::Pending {})
    );
    assert_eq!(store.enqueue(&source(), request.clone(), 1)?, queued);
    let attempt = attempt(&queued);
    assert!(
        store
            .record_final_response(
                &queued.message_id,
                "bad-history",
                AgentMessageResponse::Completed { attempt }
            )
            .is_err()
    );
    let lease = store
        .reserve_next(&state.session_id(), store.revision()?, 100, 200)?
        .unwrap();
    let witness = state
        .commit_peer_message(&state.inspection_lifecycle_identity(), &lease, &OwnedTarget)
        .await?;
    assert_eq!(witness.requests_final_response(), tracked);
    assert_eq!(
        witness.retained_presence().requests_final_response(),
        tracked
    );
    let receipt = store.finish_applied(&lease, &witness, store.revision()?)?;
    Ok((receipt, witness.history_uuid().to_owned()))
}

fn attempt(receipt: &AgentMessageReceipt) -> TurnAttemptIdentity {
    TurnAttemptIdentity {
        thread_id: receipt.target_thread_id.clone(),
        turn_id: "turn-1".into(),
        attempt_id: "attempt-1".into(),
    }
}

#[tokio::test]
async fn final_response_is_durable_bound_to_history_and_never_replaces_an_action() -> Result<()> {
    let root = kcoder_config::create_private_temp_dir("peer-final")?;
    let parent = PrivateDirectory::open_existing(root.path())?;
    let store = queue(&parent)?;
    let (receipt, history) = applied(&store, root.path(), "tracked", true).await?;
    let id = &receipt.message_id;
    let revision = store.revision()?;
    let key = request_key(&source(), "tracked")?;
    let original_body = store.access_with_archive(false, |_, tx| {
        Ok((tx.unwrap().get(&key)?.unwrap().body, false))
    })?;
    let done = AgentMessageResponse::Completed {
        attempt: attempt(&receipt),
    };
    assert!(
        store
            .record_final_response(id, "other", done.clone())
            .is_err()
    );
    assert!(
        store
            .record_final_response(id, &history, AgentMessageResponse::Pending {})
            .is_err()
    );
    let mut wrong = attempt(&receipt);
    wrong.thread_id = "different".into();
    assert!(
        store
            .record_final_response(
                id,
                &history,
                AgentMessageResponse::NoResponse { attempt: wrong }
            )
            .is_err()
    );
    assert_eq!(store.revision()?, revision);
    let recorded = store.record_final_response(id, &history, done.clone())?;
    assert_eq!(recorded.revision, revision + 1);
    assert_eq!(recorded.response, Some(done.clone()));
    assert_eq!(recorded.status, AgentMessageStatus::Applied);
    let record = store.get_record_by_message_id(id)?.unwrap();
    assert_eq!(record.receipt, recorded);
    assert_eq!(record.intent.response, Some(PeerResponseRequest::Final));
    assert_eq!(
        store.enqueue(&source(), record.intent.clone(), 1)?,
        recorded
    );
    let mut changed = record.intent;
    changed.response = None;
    assert!(
        store
            .enqueue(&source(), changed, store.revision()?)
            .is_err()
    );
    drop(store);
    let reopened =
        CrossSessionMessageStore::open_in(&parent, OsStr::new("queue"), &scope())?.unwrap();
    let before = reopened.queue_body_io_counts();
    assert_eq!(
        reopened.record_final_response(id, &history, done)?,
        recorded
    );
    assert!(
        reopened
            .record_final_response(
                id,
                &history,
                AgentMessageResponse::NoResponse {
                    attempt: attempt(&receipt)
                }
            )
            .is_err()
    );
    assert_eq!(reopened.revision()?, revision + 1);
    assert_eq!(reopened.queue_body_io_counts().1, before.1);
    let body = reopened.access_with_archive(false, |_, tx| {
        Ok((tx.unwrap().get(&key)?.unwrap().body, false))
    })?;
    assert_eq!(body, original_body);
    reopened.maintain(crate::now_millis() + BODY_RETENTION_MS + 100)?;
    assert!(reopened.get_record_by_message_id(id).is_err());
    assert_eq!(
        reopened.get_by_client_id(&source(), "tracked")?,
        Some(recorded.clone())
    );
    assert_eq!(
        reopened.get_by_message_id(&source(), id)?,
        Some(recorded.clone())
    );
    let binding = reopened.get_receipt_binding_by_message_id(id)?.unwrap();
    assert_eq!(binding.response, Some(PeerResponseRequest::Final));
    assert_eq!(binding.receipt, recorded);
    Ok(())
}

#[tokio::test]
async fn final_response_handles_precommit_rollback_and_lost_acknowledgement() -> Result<()> {
    let root = kcoder_config::create_private_temp_dir("peer-final-checkpoint")?;
    let parent = PrivateDirectory::open_existing(root.path())?;
    let store = queue(&parent)?;
    let (untracked, uuid) = applied(&store, root.path(), "untracked", false).await?;
    let unrequested = AgentMessageResponse::Completed {
        attempt: attempt(&untracked),
    };
    assert!(
        store
            .record_final_response(&untracked.message_id, &uuid, unrequested)
            .is_err()
    );
    let (receipt, uuid) = applied(&store, root.path(), "pending", true).await?;
    let id = &receipt.message_id;
    let revision = store.revision()?;
    let invalid = AgentMessageResponse::Interrupted {
        attempt: attempt(&receipt),
        reason_code: "not-a-terminal-code".into(),
    };
    assert!(store.record_final_response(id, &uuid, invalid).is_err());
    let reply = AgentMessageResponse::Interrupted {
        attempt: attempt(&receipt),
        reason_code: "turn_interrupted".into(),
    };
    FAILURE_POINT.with(|p| p.set(Some("before_sql_commit")));
    assert!(
        store
            .record_final_response(id, &uuid, reply.clone())
            .is_err()
    );
    assert!(FAILURE_POINT.with(|p| p.get()).is_none());
    assert_eq!(store.revision()?, revision);
    assert_eq!(
        store.get_by_message_id(&source(), id)?,
        Some(receipt.clone())
    );
    FAILURE_POINT.with(|p| p.set(Some("after_sql_commit")));
    assert!(
        store
            .record_final_response(id, &uuid, reply.clone())
            .is_err()
    );
    assert!(FAILURE_POINT.with(|p| p.get()).is_none());
    drop(store);
    let reopened =
        CrossSessionMessageStore::open_in(&parent, OsStr::new("queue"), &scope())?.unwrap();
    let before = reopened.queue_body_io_counts().1;
    let original = reopened.record_final_response(id, &uuid, reply.clone())?;
    assert_eq!(original.response, Some(reply));
    assert_eq!(original.revision, revision + 1);
    assert_eq!(reopened.queue_body_io_counts().1, before);
    assert!(
        reopened
            .pending_for_target(&receipt.target_thread_id)?
            .is_empty()
    );
    Ok(())
}

fn old_row(
    receipt: &AgentMessageReceipt,
    revision: u64,
    response: &AgentMessageResponse,
) -> serde_json::Value {
    let hash = matches!(response, AgentMessageResponse::Completed { .. }).then(|| "a".repeat(64));
    serde_json::json!({
       "revision":revision,"response":response,
       "replyClientMessageId":format!("reply-{}",receipt.message_id),
       "bodySha256":hash,"replyBodySha256":"b".repeat(64),
       "replyMode":"wake_if_idle","replyExpectedTurnId":null,
       "replyUntilMs":1798256282566u64
    })
}

fn store_old_row(
    store: &CrossSessionMessageStore,
    receipt: &AgentMessageReceipt,
    body: &serde_json::Value,
) -> Result<()> {
    let key = format!("peer-result/{}", receipt.message_id);
    store.access_with_archive(true, |data, archive| {
        let tx = archive.unwrap();
        assert!(tx.insert(&DurableReceiptArchiveRow {
            request_key: key.clone(),
            message_id: key,
            body: serde_json::to_vec(body)?
        })?);
        data.revision = next_revision(data)?;
        Ok(((), true))
    })
}

#[tokio::test]
async fn legacy_final_response_reads_each_terminal_without_republishing_reply_metadata()
-> Result<()> {
    for status in ["completed", "none", "interrupted"] {
        let root = kcoder_config::create_private_temp_dir("peer-previous-result")?;
        let parent = PrivateDirectory::open_existing(root.path())?;
        let store = queue(&parent)?;
        let (receipt, uuid) = applied(&store, root.path(), "earlier", true).await?;
        let attempt = attempt(&receipt);
        let result = match status {
            "completed" => AgentMessageResponse::Completed { attempt },
            "none" => AgentMessageResponse::NoResponse { attempt },
            _ => AgentMessageResponse::Interrupted {
                attempt,
                reason_code: "peer_consumer_interrupted".into(),
            },
        };
        let revision = store.revision()? + 1;
        let row = old_row(&receipt, revision, &result);
        store_old_row(&store, &receipt, &row)?;
        drop(store);
        let store =
            CrossSessionMessageStore::open_in(&parent, OsStr::new("queue"), &scope())?.unwrap();
        let before = store.queue_body_io_counts().1;
        let mut expected = receipt.clone();
        expected.revision = revision;
        expected.response = Some(result.clone());
        assert_eq!(
            store.get_by_client_id(&source(), "earlier")?,
            Some(expected.clone())
        );
        assert_eq!(
            store.record_final_response(&receipt.message_id, &uuid, result)?,
            expected
        );
        assert_eq!(store.queue_body_io_counts().1, before);
        assert_eq!(store.revision()?, revision);
        store.access_with_archive(false, |_, tx| {
            let key = format!("peer-result/{}", receipt.message_id);
            assert_eq!(
                tx.unwrap().get(&key)?.unwrap().body,
                serde_json::to_vec(&row)?
            );
            Ok(((), false))
        })?;
    }
    Ok(())
}

#[tokio::test]
async fn malformed_or_contradictory_old_result_never_turns_into_a_new_write() -> Result<()> {
    let root = kcoder_config::create_private_temp_dir("peer-previous-invalid")?;
    let parent = PrivateDirectory::open_existing(root.path())?;
    let store = queue(&parent)?;
    let (receipt, uuid) = applied(&store, root.path(), "old", true).await?;
    let revision = store.revision()?;
    let result = AgentMessageResponse::NoResponse {
        attempt: attempt(&receipt),
    };
    let row = old_row(&receipt, revision + 1, &result);
    let key = format!("peer-result/{}", receipt.message_id);
    for (field, bad) in [
        ("revision", serde_json::json!(revision)),
        ("revision", serde_json::json!(revision + 2)),
        ("replyClientMessageId", serde_json::json!("bad id")),
        ("replyBodySha256", serde_json::json!("bad hash")),
        ("bodySha256", serde_json::json!("a".repeat(64))),
        ("replyMode", serde_json::json!("unexpected")),
        ("replyExpectedTurnId", serde_json::json!("other")),
        ("replyUntilMs", serde_json::json!(0)),
        ("unknown", serde_json::json!(true)),
        ("response", serde_json::json!({"status":"pending"})),
    ] {
        let mut malformed = row.clone();
        malformed[field] = bad;
        let rollback: Result<()> = store.access_with_archive(true, |_, archive| {
            let tx = archive.unwrap();
            assert!(tx.insert(&DurableReceiptArchiveRow {
                request_key: key.clone(),
                message_id: key.clone(),
                body: serde_json::to_vec(&malformed)?
            })?);
            assert!(
                store
                    .terminal_by_message_id(tx, &receipt.message_id, revision + 1)
                    .is_err(),
                "accepted {field}"
            );
            anyhow::bail!("test rollback")
        });
        assert_eq!(rollback.unwrap_err().to_string(), "test rollback");
    }
    let mut missing = row.clone();
    missing.as_object_mut().unwrap().remove("bodySha256");
    store_old_row(&store, &receipt, &missing)?;
    let before = store.queue_body_io_counts().1;
    assert!(store.get_by_client_id(&source(), "old").is_err());
    assert!(
        store
            .record_final_response(&receipt.message_id, &uuid, result)
            .is_err()
    );
    assert_eq!(store.queue_body_io_counts().1, before);
    Ok(())
}

#[tokio::test]
async fn concurrent_finalizers_keep_one_no_response_after_payload_retirement() -> Result<()> {
    let root = kcoder_config::create_private_temp_dir("peer-result-compete")?;
    let parent = PrivateDirectory::open_existing(root.path())?;
    let store = queue(&parent)?;
    let (receipt, history) = applied(&store, root.path(), "race", true).await?;
    let other = CrossSessionMessageStore::open_in(&parent, OsStr::new("queue"), &scope())?.unwrap();
    store.maintain(crate::now_millis() + BODY_RETENTION_MS + 100)?;
    let before = store.revision()?;
    let id = &receipt.message_id;
    assert!(store.get_record_by_message_id(id).is_err());
    let no_response = AgentMessageResponse::NoResponse {
        attempt: attempt(&receipt),
    };
    let start = std::sync::Barrier::new(2);
    let complete = |writer: &CrossSessionMessageStore| {
        start.wait();
        writer.record_final_response(id, &history, no_response.clone())
    };
    let (first, second) = std::thread::scope(|threads| {
        let peer = threads.spawn(|| complete(&other));
        let ours = complete(&store);
        (ours, peer.join().unwrap())
    });
    let first = first?;
    assert_eq!(first, second?);
    assert_eq!(first.revision, before + 1);
    assert_eq!(first.response, Some(no_response));
    assert_eq!(store.revision()?, before + 1);
    assert!(store.get_record_by_message_id(id).is_err());
    Ok(())
}
