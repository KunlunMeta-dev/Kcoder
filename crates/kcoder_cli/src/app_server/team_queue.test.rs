use super::*;

#[tokio::test]
async fn route_sends_only_private_results_to_the_caller_and_preserves_public_events() {
    let (events, mut public) = mpsc::channel(8);
    let (sender, mut queue) = channel();
    let wake = Arc::new(tokio::sync::Notify::new());
    let sender = sender.with_wake(wake.clone());
    let caller = tokio::spawn(async move {
        sender
            .call(
                method::THREAD_CREATION_READ,
                json!({"clientRequestId":"owned"}),
            )
            .await
    });
    queue.receive().await;
    let request = queue.take(&events, true).unwrap();
    let tx = request.outbound;
    let id = request.id;
    let started = json!({"method":"thread/started","params":{"threadId":"member"}});
    let question = json!({"method":"approval/request","id":42,"params":{"threadId":"member"}});
    tx.send(started.clone()).await.unwrap();
    tx.send(success_response(id.clone(), json!({"receipt":"private"})))
        .await
        .unwrap();
    tx.send(question.clone()).await.unwrap();
    tx.send(success_response(id, json!({"receipt":"duplicate"})))
        .await
        .unwrap();
    let completed = json!({"method":"turn/completed","params":{"threadId":"member"}});
    tx.send(completed.clone()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), wake.notified())
        .await
        .unwrap();
    drop(tx);
    assert_eq!(caller.await.unwrap().unwrap(), json!({"receipt":"private"}));
    assert_eq!(public.recv().await.unwrap(), started);
    assert_eq!(public.recv().await.unwrap(), question);
    assert_eq!(public.recv().await.unwrap(), completed);
    queue.finish().await;
    assert!(public.try_recv().is_err());
}

#[tokio::test]
async fn queued_turn_rechecks_revocation_at_dispatch_and_never_replays() {
    let (events, _public) = mpsc::channel(1);
    let (sender, mut queue) = channel();
    let allowed = Arc::new(AtomicBool::new(true));
    let check = allowed.clone();
    let caller = tokio::spawn(async move {
        sender
            .call_if(
                method::TURN_START,
                json!({"threadId":"member"}),
                move || {
                    ensure!(check.load(Ordering::Acquire), "team_run_stopped");
                    Ok(())
                },
            )
            .await
    });
    queue.receive().await;
    allowed.store(false, Ordering::Release);
    assert!(queue.take(&events, true).is_none());
    assert_eq!(
        caller.await.unwrap().unwrap_err().to_string(),
        "team_run_stopped"
    );
    assert!(queue.is_idle());
}

#[tokio::test]
async fn owner_shutdown_settles_queued_calls_without_granting_unscoped_interrupts() {
    let (sender, mut queue) = channel();
    assert!(sender.call("thread/delete", json!({})).await.is_err());
    assert!(
        sender
            .call(method::TURN_INTERRUPT, json!({"threadId":"member"}))
            .await
            .is_err()
    );
    let caller = tokio::spawn(async move {
        sender
            .call(method::TURN_RECEIPT_READ, json!({"threadId":"member"}))
            .await
    });
    queue.receive().await;
    assert!(!queue.is_idle());
    queue.close();
    assert!(caller.await.unwrap().is_err());
    queue.finish().await;
}

#[test]
fn only_the_exact_pre_registration_rejection_allows_reuse_of_the_original_key() {
    let busy = json!({"code":TURN_ALREADY_RUNNING,"message":kcoder_runtime_driver::TURN_BUSY_BEFORE_REGISTRATION_MESSAGE});
    assert!(before_registration(&busy, "m"));
    assert!(!before_registration(
        &json!({"code":TURN_ALREADY_RUNNING,"message":"stale operation"}),
        "m"
    ));
    let maintenance = json!({"code":kcoder_app_protocol::THREAD_MAINTENANCE_BUSY,"data":{"threadId":"m","operation":"compact"}});
    assert!(before_registration(&maintenance, "m"));
    assert!(!before_registration(&maintenance, "other"));
    assert!(!before_registration(&json!({"code":-32028}), "m"));
}
