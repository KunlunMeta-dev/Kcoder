use super::*;

#[tokio::test]
async fn stale_peer_maintenance_completion_cannot_finish_a_new_foreground_turn() {
    let (raw_tx, mut rx) = mpsc::channel(16);
    let tx = AppEventSender::new(raw_tx);
    let mut app = ReplApp {
        peer_idle_generation: Some(7),
        ..ReplApp::default()
    };
    let task = tokio::spawn(std::future::pending());
    app.begin_turn(task, CancellationToken::new());
    assert_eq!(app.peer_idle_generation, None);
    crate::peer_messages::finish_idle_delivery(&mut app, &tx, 7);
    assert!(
        app.turn_state.is_active(),
        "the old peer completion cannot close the new task"
    );
    assert!(rx.try_recv().is_err());
    if let Some(task) = app.abort_turn_for_shutdown() {
        task.abort();
        let _ = task.await;
    }
}

#[tokio::test]
async fn enqueue_only_maintenance_finish_does_not_manufacture_a_goal_or_model_wake() {
    let (raw_tx, mut rx) = mpsc::channel(16);
    let tx = AppEventSender::new(raw_tx);
    let mut app = ReplApp::default();
    let task = tokio::spawn(async {});
    app.begin_turn(task, CancellationToken::new());
    app.peer_idle_generation = Some(8);
    crate::peer_messages::finish_idle_delivery(&mut app, &tx, 8);
    assert!(!app.turn_state.is_active());
    assert!(
        rx.try_recv().is_err(),
        "peer maintenance alone does not enter the automatic turn scheduler"
    );
}

#[tokio::test]
async fn empty_peer_probe_owns_the_session_without_switching_its_display() {
    let (raw_tx, mut rx) = mpsc::channel(16);
    let tx = AppEventSender::new(raw_tx);
    let mut app = ReplApp::default();
    let generation = app.path_previews.begin();
    let cancel = CancellationToken::new();
    app.turn_state = TurnState::Starting {
        handle: tokio::spawn(async {}),
        cancel: cancel.clone(),
    };
    app.peer_idle_generation = Some(generation);

    assert!(app.turn_lifecycle_in_progress());
    assert!(app.has_interruptible_turn());
    assert!(!app.has_visible_turn_activity());
    assert!(!app.status_indicator_visible());
    assert!(app.terminal_title_text().starts_with("[READY]"));
    app.turn_state.cancel_flag().unwrap().cancel();
    assert!(cancel.is_cancelled());

    let handled = crate::peer_messages::finish_idle_delivery(&mut app, &tx, generation);
    assert!(!handled.redraw);
    assert!(!app.turn_lifecycle_in_progress());
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn peer_handoff_displays_activity_only_when_the_model_turn_starts() {
    let mut app = ReplApp::default();
    let generation = app.path_previews.begin();
    app.turn_state = TurnState::Starting {
        handle: tokio::spawn(std::future::pending()),
        cancel: CancellationToken::new(),
    };
    app.peer_idle_generation = Some(generation);
    assert!(app.recent_turn_transcript_start.is_none());

    app.mark_turn_started();

    assert!(app.peer_idle_generation.is_none());
    assert!(app.has_visible_turn_activity());
    assert!(app.terminal_title_text().starts_with("[RUN]"));
    assert_eq!(app.path_previews.next_generation(), generation + 1);
    assert!(app.recent_turn_transcript_start.is_some());
    if let Some(task) = app.abort_turn_for_shutdown() {
        let _ = task.await;
    }
}
