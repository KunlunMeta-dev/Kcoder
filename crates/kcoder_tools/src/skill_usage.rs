//! Bound skill telemetry jobs without occupying an async tool worker.

use crate::skill_telemetry;
use std::path::PathBuf;
use tokio::sync::Semaphore;
use tracing::warn;

static USAGE_WRITERS: Semaphore = Semaphore::const_new(4);

pub(crate) async fn record_skill_use_for_source_async(
    cwd: PathBuf,
    user_root: PathBuf,
    name: String,
    source: PathBuf,
) {
    run_usage_write(move || {
        skill_telemetry::record_skill_use_for_source(&cwd, &user_root, &name, &source);
    })
    .await;
}

pub(crate) async fn record_skill_views_for_sources(
    cwd: PathBuf,
    user_root: PathBuf,
    entries: Vec<(String, PathBuf)>,
) {
    run_usage_write(move || {
        skill_telemetry::record_skill_views_for_sources(&cwd, &user_root, entries);
    })
    .await;
}

async fn run_usage_write(write: impl FnOnce() + Send + 'static) {
    let permit = USAGE_WRITERS
        .acquire()
        .await
        .expect("usage writer limit is never closed");
    // Wait for persistence before returning. Once dispatched, the bounded
    // write still owns its selected store if the caller gets canceled.
    if let Err(error) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        write();
    })
    .await
    {
        warn!(%error, "skill usage telemetry worker failed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn skill_use_keeps_the_executor_responsive_while_waiting_for_the_store() {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path().join("workspace");
        let root = skill_telemetry::project_skills_root(&cwd);
        let path = skill_telemetry::usage_path(&root);
        let (held, ready) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _lock = kcoder_memory::MemoryFileLock::acquire(&path).unwrap();
            held.send(()).unwrap();
            // Release even if a regression blocks the test's only async thread.
            let _ = released.recv_timeout(Duration::from_secs(3));
        });
        ready.recv().unwrap();

        let record = record_skill_use_for_source_async(
            cwd,
            tmp.path().join("profile/skills"),
            "project-demo".into(),
            root.join("project-demo/SKILL.md"),
        );
        tokio::pin!(record);
        tokio::select! {
            biased;
            _ = &mut record => panic!("recording completed while the usage store was locked"),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        release.send(()).unwrap();
        record.await;
        holder.join().unwrap();

        let store = skill_telemetry::load_store(&root).unwrap();
        assert_eq!(store.skills["project-demo"].use_count, 1);
    }
}
