//! Success never follows an elapsed deadline, and deny-target tracking exhaustion is
//! permanent across later calls, clones and threads.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{
    MAX_WORKSPACE_OBSERVED_DENY_TARGETS, ReadControl, ReadLimits, ScanLimits,
    WorkspaceReadCapability, WorkspaceReadError, WorkspaceRelativePath,
};
use std::fs;
use std::time::{Duration, Instant};

/// Time spent outside the operation between the two `Instant` samples of the test.
const MEASUREMENT_MARGIN: Duration = Duration::from_micros(500);

#[test]
fn large_reads_and_scans_never_succeed_after_their_deadline() {
    let fixture = Fixture::new();
    let size = 4 * 1024 * 1024;
    write(&fixture.path("large.bin"), &vec![0x5a; size]);
    fs::create_dir(fixture.path("many")).unwrap();
    for index in 0..3_000 {
        write(&fixture.path(&format!("many/{index}")), b"m");
    }
    let capability = fixture.open(&[]);
    let limits = ReadLimits::new(size as u64).unwrap();
    for millis in [5, 10, 25, 50] {
        let timeout = Duration::from_millis(millis);
        let started = Instant::now();
        let result = capability.read_file(
            &rel("large.bin"),
            limits,
            &mut ReadControl::new().with_timeout(timeout).unwrap(),
        );
        let elapsed = started.elapsed();
        match &result {
            Ok(snapshot) => {
                assert!(
                    elapsed < timeout + MEASUREMENT_MARGIN,
                    "read Ok after {elapsed:?} with {timeout:?}"
                );
                assert_eq!(snapshot.bytes().len(), size);
            }
            Err(error) => assert_eq!(*error, WorkspaceReadError::TimedOut, "{timeout:?}"),
        }
        eprintln!("read {timeout:?}: {elapsed:?} ok={}", result.is_ok());
        let started = Instant::now();
        let result = capability.scan(
            &rel("many"),
            ScanLimits::new(5_000, 1).unwrap(),
            &mut ReadControl::new().with_timeout(timeout).unwrap(),
        );
        let elapsed = started.elapsed();
        match &result {
            Ok(scan) => {
                assert!(
                    elapsed < timeout + MEASUREMENT_MARGIN,
                    "scan Ok after {elapsed:?} with {timeout:?}"
                );
                assert_eq!(scan.entries().len(), 3_000);
            }
            Err(error) => assert_eq!(*error, WorkspaceReadError::TimedOut, "{timeout:?}"),
        }
        eprintln!("scan {timeout:?}: {elapsed:?} ok={}", result.is_ok());
    }
    // With an ample deadline the same operations still succeed.
    assert_eq!(
        capability
            .read_file(&rel("large.bin"), limits, &mut ReadControl::new())
            .unwrap()
            .bytes()
            .len(),
        size
    );
}

fn probe(capability: &WorkspaceReadCapability) -> Result<(), WorkspaceReadError> {
    capability
        .entry_identity(&rel("README.md"), &mut ReadControl::new())
        .map(drop)
}

#[test]
fn deny_target_churn_exhausts_permanently_without_forgetting_targets() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.path("kept")).unwrap();
    let capability = fixture.open(&["churn"]);
    let churn = fixture.path("churn");
    // Each round creates a distinct target (earlier ones stay alive, so inode numbers
    // cannot be reused) and lets one operation observe it.
    let mut first_rejection = None;
    for round in 0..=MAX_WORKSPACE_OBSERVED_DENY_TARGETS {
        write(&churn, b"c");
        let result = probe(&capability);
        if result.is_err() {
            assert_eq!(result, Err(WorkspaceReadError::DenyRuleUnverifiable));
            first_rejection = Some(round);
            break;
        }
        fs::rename(&churn, fixture.path(&format!("kept/{round}"))).unwrap();
    }
    assert_eq!(first_rejection, Some(MAX_WORKSPACE_OBSERVED_DENY_TARGETS));
    let exhausted = Err(WorkspaceReadError::DenyRuleUnverifiable);
    // The same, never-recorded target is still present: still refused.
    assert_eq!(probe(&capability), exhausted);
    // The target is absent now: still refused.
    fs::rename(&churn, fixture.path("kept/last")).unwrap();
    assert_eq!(probe(&capability), exhausted);
    assert_eq!(
        read(&capability, "README.md").unwrap_err(),
        WorkspaceReadError::DenyRuleUnverifiable
    );
    assert_eq!(
        capability
            .scan(
                &WorkspaceRelativePath::root(),
                scan_limits(),
                &mut ReadControl::new()
            )
            .unwrap_err(),
        WorkspaceReadError::DenyRuleUnverifiable
    );
    // Clones share the exhausted state, also concurrently.
    let clone = capability.clone();
    assert_eq!(probe(&clone), exhausted);
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let clone = capability.clone();
                scope.spawn(move || probe(&clone))
            })
            .collect();
        for handle in handles {
            assert_eq!(handle.join().unwrap(), exhausted);
        }
    });
    // A previously observed target stays denied for a fresh capability only through
    // its own rules; the exhausted one never recovers.
    assert_eq!(probe(&capability), exhausted);
    let fresh = fixture.open(&["churn"]);
    assert!(probe(&fresh).is_ok());
}
