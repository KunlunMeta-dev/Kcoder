use super::*;
use std::sync::Barrier;
use std::time::Duration;

#[tokio::test]
async fn enrollment_is_observed_until_dropped_and_drain_waits_for_it() {
    let scope = WorkspaceIoScope::new();
    scope.drain().await;
    let token = CancellationToken::new();
    let enrollment = scope.enroll(&token).unwrap();
    assert_eq!(scope.outstanding(), 1);
    let waiting = tokio::time::timeout(Duration::from_millis(50), scope.drain()).await;
    assert!(
        waiting.is_err(),
        "drain must not settle while work is alive"
    );
    let dropper = std::thread::spawn(move || drop(enrollment));
    tokio::time::timeout(Duration::from_secs(5), scope.drain())
        .await
        .expect("drain settles after the enrollment drops");
    dropper.join().unwrap();
    assert_eq!(scope.outstanding(), 0);
    assert!(!token.is_cancelled(), "drain alone never cancels work");
}

#[tokio::test]
async fn close_cancels_only_enrolled_work_and_refuses_later_admission() {
    let scope = WorkspaceIoScope::new();
    let peer = WorkspaceIoScope::new();
    let parent = CancellationToken::new();
    let child = parent.child_token();
    let enrolled = scope.enroll(&child).unwrap();
    let peer_token = CancellationToken::new();
    let peer_work = peer.enroll(&peer_token).unwrap();
    scope.close();
    assert!(child.is_cancelled());
    assert!(!parent.is_cancelled(), "the turn token is never cancelled");
    assert!(!peer_token.is_cancelled(), "a peer scope is independent");
    assert_eq!(
        scope.enroll(&CancellationToken::new()).unwrap_err(),
        WorkspaceIoScopeClosed
    );
    drop(enrolled);
    scope.close_and_drain().await;
    scope.close_and_drain().await;
    scope.close();
    assert!(scope.is_closed() && scope.outstanding() == 0);
    assert!(!peer.is_closed() && peer.outstanding() == 1);
    drop(peer_work);
    assert!(peer.enroll(&CancellationToken::new()).is_ok());
}

#[test]
fn concurrent_admission_and_close_never_leave_uncancelled_work() {
    for _ in 0..50 {
        let scope = WorkspaceIoScope::new();
        let start = Arc::new(Barrier::new(9));
        let threads = (0..8)
            .map(|_| {
                let scope = scope.clone();
                let start = start.clone();
                std::thread::spawn(move || {
                    start.wait();
                    let mut held = Vec::new();
                    for _ in 0..64 {
                        let token = CancellationToken::new();
                        match scope.enroll(&token) {
                            Ok(enrollment) => held.push((token, enrollment)),
                            Err(WorkspaceIoScopeClosed) => {
                                assert!(scope.is_closed());
                                break;
                            }
                        }
                    }
                    held
                })
            })
            .collect::<Vec<_>>();
        start.wait();
        scope.close();
        // After close returns, nothing new is admitted and every admitted unit is
        // cancelled, whichever side of the close it raced on.
        assert!(scope.enroll(&CancellationToken::new()).is_err());
        for thread in threads {
            for (token, enrollment) in thread.join().unwrap() {
                assert!(token.is_cancelled());
                drop(enrollment);
            }
        }
        assert_eq!(scope.outstanding(), 0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drain_does_not_lose_a_settlement_racing_its_check() {
    for _ in 0..200 {
        let scope = WorkspaceIoScope::new();
        let enrollment = scope.enroll(&CancellationToken::new()).unwrap();
        let dropper = std::thread::spawn(move || drop(enrollment));
        tokio::time::timeout(Duration::from_secs(5), scope.close_and_drain())
            .await
            .expect("no lost wakeup");
        dropper.join().unwrap();
    }
}
