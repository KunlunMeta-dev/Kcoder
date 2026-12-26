//! Ownership of strict blocking work: enrollment, cancellation, outer future drop,
//! queued work, close/drain and peer independence. Test closures coordinate through
//! std channels; nothing in production code has a test hook.
#![cfg(target_os = "linux")]
use super::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;

struct Fixture {
    _temp: tempfile::TempDir,
    root: std::path::PathBuf,
}

fn fixture() -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    std::fs::write(root.join("file.txt"), b"body").unwrap();
    Fixture { _temp: temp, root }
}

fn context(fixture: &Fixture, abort: Option<CancellationToken>) -> ToolContext {
    let capability = WorkspaceReadCapability::open(&fixture.root, &[]).unwrap();
    let ctx = ToolContext::new(kcoder_state::AppState::new(fixture.root.clone()))
        .with_group_workspace_read(capability);
    match abort {
        Some(token) => ctx.with_abort_token(token),
        None => ctx,
    }
}

fn scope(ctx: &ToolContext) -> scope::WorkspaceIoScope {
    ctx.group_workspace_io_scope().unwrap().clone()
}

/// Records when a real descriptor opened by the worker is closed.
struct TrackedFile {
    _file: std::fs::File,
    closed: Arc<AtomicBool>,
}

impl Drop for TrackedFile {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn completed_and_failed_work_settle_the_scope() {
    let fixture = fixture();
    let ctx = context(&fixture, None);
    let snapshot = run_blocking(&ctx, Duration::from_secs(5), |worker| {
        let path = WorkspaceRelativePath::parse("file.txt").unwrap();
        let limits = crate::group_chat::workspace_read::ReadLimits::new(16).unwrap();
        worker
            .capability
            .read_file(&path, limits, &mut worker.control()?)
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(snapshot.bytes(), b"body");
    assert_eq!(scope(&ctx).outstanding(), 0);
    let error = run_blocking(&ctx, Duration::from_secs(5), |worker| {
        worker.capability.read_file(
            &WorkspaceRelativePath::parse("missing").unwrap(),
            crate::group_chat::workspace_read::ReadLimits::new(16).unwrap(),
            &mut worker.control()?,
        )
    })
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::NotFound);
    let panicked = run_blocking(&ctx, Duration::from_secs(5), |_| -> () {
        panic!("worker panic is contained")
    })
    .await;
    assert!(matches!(panicked, Err(ToolError::Execution(_))));
    assert_eq!(scope(&ctx).outstanding(), 0);
}

#[tokio::test]
async fn one_deadline_bounds_every_operation_of_a_call() {
    let fixture = fixture();
    let ctx = context(&fixture, None);
    let (first, later) = run_blocking(&ctx, Duration::from_millis(50), |worker| {
        let first = worker.control().map(|_| ());
        std::thread::sleep(Duration::from_millis(80));
        // A later operation of the same call gets no fresh timeout.
        (first, worker.control().map(|_| ()))
    })
    .await
    .unwrap();
    assert_eq!(first, Ok(()));
    assert_eq!(later.unwrap_err(), WorkspaceReadError::TimedOut);
    assert!(failure("grep", WorkspaceReadError::TimedOut).is_ok_and(|output| output.is_error));
}

#[tokio::test]
async fn turn_cancellation_reaches_running_work_and_waits_for_it() {
    let fixture = fixture();
    let turn = CancellationToken::new();
    let ctx = context(&fixture, Some(turn.clone()));
    let (started, started_rx) = mpsc::channel();
    let closed = Arc::new(AtomicBool::new(false));
    let tracked = closed.clone();
    let file = fixture.root.join("file.txt");
    let call = run_blocking(&ctx, Duration::from_secs(30), move |worker| {
        let _held = TrackedFile {
            _file: std::fs::File::open(&file).unwrap(),
            closed: tracked,
        };
        started.send(()).unwrap();
        while worker.poll().is_ok() {
            std::thread::sleep(Duration::from_millis(1));
        }
        worker.poll()
    });
    let canceller = async {
        tokio::task::spawn_blocking(move || started_rx.recv().unwrap())
            .await
            .unwrap();
        turn.cancel();
    };
    let (result, ()) = tokio::join!(call, canceller);
    assert!(matches!(result, Err(ToolError::Aborted)));
    assert!(
        closed.load(Ordering::SeqCst),
        "descriptor closed before settling"
    );
    assert_eq!(scope(&ctx).outstanding(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropped_awaiting_future_leaves_observable_work_until_it_really_ends() {
    let fixture = fixture();
    let ctx = context(&fixture, None);
    let scope = scope(&ctx);
    let (started, started_rx) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let closed = Arc::new(AtomicBool::new(false));
    let tracked = closed.clone();
    let file = fixture.root.join("file.txt");
    let task_ctx = ctx.clone();
    let task = tokio::spawn(async move {
        run_blocking(&task_ctx, Duration::from_secs(30), move |_| {
            let _held = TrackedFile {
                _file: std::fs::File::open(&file).unwrap(),
                closed: tracked,
            };
            started.send(()).unwrap();
            // Stands in for one system call that ignores cancellation.
            let _ = release_rx.recv();
        })
        .await
    });
    tokio::task::spawn_blocking(move || started_rx.recv().unwrap())
        .await
        .unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(
        scope.outstanding(),
        1,
        "lost JoinHandle does not hide the work"
    );
    let pending = tokio::time::timeout(Duration::from_millis(100), scope.close_and_drain()).await;
    assert!(
        pending.is_err(),
        "drain cannot succeed while the work is alive"
    );
    assert!(!closed.load(Ordering::SeqCst));
    assert!(matches!(
        run_blocking(&ctx, Duration::from_secs(1), |_| ()).await,
        Err(ToolError::Execution(message)) if message.contains("closed")
    ));
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), scope.close_and_drain())
        .await
        .expect("drain settles after the work returns");
    assert!(
        closed.load(Ordering::SeqCst),
        "descriptor closed before drain completed"
    );
    assert_eq!(scope.outstanding(), 0);
}

#[test]
fn queued_work_whose_future_was_dropped_is_still_drained() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let fixture = fixture();
        let ctx = context(&fixture, None);
        let scope = scope(&ctx);
        let (started, started_rx) = mpsc::channel();
        let (release, release_rx) = mpsc::channel::<()>();
        let first_ctx = ctx.clone();
        let first = tokio::spawn(async move {
            run_blocking(&first_ctx, Duration::from_secs(30), move |_| {
                started.send(()).unwrap();
                let _ = release_rx.recv();
            })
            .await
        });
        // The only blocking thread is busy; wait without using another one.
        while started_rx.try_recv().is_err() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let ran = Arc::new(AtomicBool::new(false));
        let observed = ran.clone();
        let queued_ctx = ctx.clone();
        let queued = tokio::spawn(async move {
            run_blocking(&queued_ctx, Duration::from_secs(30), move |worker| {
                observed.store(true, Ordering::SeqCst);
                worker.poll()
            })
            .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(scope.outstanding(), 2);
        queued.abort();
        let _ = queued.await;
        assert_eq!(
            scope.outstanding(),
            2,
            "queued work is enrolled before it starts"
        );
        scope.close();
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), scope.drain())
            .await
            .expect("queued work runs, observes cancellation and settles");
        assert!(ran.load(Ordering::SeqCst));
        assert!(matches!(first.await.unwrap(), Err(ToolError::Aborted)));
        assert_eq!(scope.outstanding(), 0);
    });
}

#[tokio::test]
async fn clones_share_one_scope_and_independent_contexts_stay_usable() {
    let fixture = fixture();
    let turn = CancellationToken::new();
    let owner = context(&fixture, Some(turn.clone()));
    let clone = owner.clone();
    let peer = context(&fixture, Some(turn.clone()));
    clone
        .group_workspace_io_scope()
        .unwrap()
        .close_and_drain()
        .await;
    assert!(owner.group_workspace_io_scope().unwrap().is_closed());
    assert!(
        run_blocking(&owner, Duration::from_secs(1), |_| ())
            .await
            .is_err()
    );
    assert!(
        !turn.is_cancelled(),
        "closing a scope never cancels the turn"
    );
    assert!(!peer.group_workspace_io_scope().unwrap().is_closed());
    run_blocking(&peer, Duration::from_secs(1), |_| ())
        .await
        .unwrap();
    assert!(
        ToolContext::new(kcoder_state::AppState::new(fixture.root.clone()))
            .group_workspace_io_scope()
            .is_none()
    );
}
