use super::{FileTarget, commit::blocking_commit};
use crate::{ApplyPatchTool, FileEditTool, FileWriteTool, Tool, ToolContext, ToolError};
use kcoder_state::AppState;
use serde_json::json;
use std::fs;
use std::io::{self, Read};
use tokio_util::sync::CancellationToken;

// Supply some bytes to the real staging file before injecting the event.
// Only the worker that owns this reader can hit the boundary.
struct DuringWrite<F>(Option<F>, bool);

impl<F: FnOnce() -> io::Result<()>> Read for DuringWrite<F> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        if !self.1 {
            self.1 = true;
            buffer[0] = b'a';
            return Ok(1);
        }
        if let Some(event) = self.0.take() {
            event()?;
            buffer[0] = b'b';
            return Ok(1);
        }
        Ok(0)
    }
}

#[tokio::test]
async fn cancellation_or_io_failure_while_staging_never_exposes_partial_content() {
    for cancel in [true, false] {
        for exists in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("output.txt");
            if exists {
                fs::write(&path, b"original\r\n").unwrap()
            }
            let token = CancellationToken::new();
            let ctx = ToolContext::new(AppState::new(dir.path())).with_abort_token(token.clone());
            let target = FileTarget::capture(&ctx, &path).unwrap();
            let observed = path.clone();
            let result = blocking_commit(&ctx, move |worker| {
                let event = move || {
                    assert_eq!(
                        fs::read(&observed).ok(),
                        exists.then(|| b"original\r\n".to_vec())
                    );
                    if !cancel {
                        return Err(io::Error::other("injected short write"));
                    }
                    token.cancel();
                    Ok(())
                };
                target.publish(worker, &mut DuringWrite(Some(event), false), None)
            })
            .await;
            if cancel {
                assert!(matches!(result, Err(ToolError::Aborted)))
            } else {
                assert!(matches!(result, Err(ToolError::Execution(_))))
            }
            assert_eq!(
                fs::read(path).ok(),
                exists.then(|| b"original\r\n".to_vec())
            );
            assert_eq!(
                fs::read_dir(dir.path()).unwrap().count(),
                usize::from(exists)
            );
        }
    }
}

#[tokio::test]
async fn dropping_the_async_owner_disarms_an_already_running_worker() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("out.txt");
    fs::write(&path, b"original").unwrap();
    let ctx = ToolContext::new(AppState::new(dir.path()));
    let target = FileTarget::capture(&ctx, &path).unwrap();
    let (ready, staging) = tokio::sync::oneshot::channel();
    let (resume, paused) = std::sync::mpsc::channel();
    let (done, ended) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        blocking_commit(&ctx, move |worker| {
            let event = move || {
                ready.send(()).unwrap();
                paused
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .unwrap();
                Ok(())
            };
            let result = target.publish(worker, &mut DuringWrite(Some(event), false), None);
            done.send(result.is_err()).unwrap();
            result
        })
        .await
    });
    staging.await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    resume.send(()).unwrap();
    assert!(ended.await.unwrap());
    assert_eq!(fs::read(&path).unwrap(), b"original");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn a_late_worker_never_overwrites_a_new_revision_or_a_concurrent_creation() {
    for exists in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out.txt");
        if exists {
            fs::write(&path, b"before").unwrap()
        }
        let ctx = ToolContext::new(AppState::new(dir.path()));
        let target = FileTarget::capture(&ctx, &path).unwrap();
        let event = || fs::write(&path, b"another author");
        let result = target.publish(
            &CancellationToken::new(),
            &mut DuringWrite(Some(event), false),
            None,
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"another author");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}

#[tokio::test]
async fn a_patch_move_keeps_a_changed_source_and_its_existing_destination() {
    let dir = tempfile::tempdir().unwrap();
    let from = dir.path().join("from.txt");
    let to = dir.path().join("to.txt");
    fs::write(&from, b"old").unwrap();
    fs::write(&to, b"destination").unwrap();
    let ctx = ToolContext::new(AppState::new(dir.path()));
    let source = FileTarget::capture(&ctx, &from).unwrap();
    let target = FileTarget::capture(&ctx, &to).unwrap();
    let event = || fs::write(&from, b"concurrent change");
    assert!(
        target
            .publish(
                &CancellationToken::new(),
                &mut DuringWrite(Some(event), false),
                Some(&source)
            )
            .is_err()
    );
    assert!(source.delete(&ctx).await.is_err());
    assert_eq!(fs::read(from).unwrap(), b"concurrent change");
    assert_eq!(fs::read(to).unwrap(), b"destination");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[cfg(unix)]
#[tokio::test]
async fn ordinary_edit_replaces_the_inode_and_preserves_executable_mode_and_crlf() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("run.sh");
    fs::write(&path, b"one\r\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o751)).unwrap();
    let original = fs::File::open(&path).unwrap();
    let state = AppState::new(dir.path());
    state.record_file_read(
        path.clone(),
        Some("one\n".into()),
        original.metadata().unwrap().modified().ok(),
        None,
        None,
    );
    let ctx = ToolContext::new(state);
    let result = FileEditTool
        .call(
            json!({"file_path":path, "old_string":"one", "new_string":"two"}),
            &ctx,
        )
        .await
        .unwrap();
    assert!(!result.is_error);
    let after = fs::metadata(&path).unwrap();
    assert_ne!(original.metadata().unwrap().ino(), after.ino());
    assert_eq!(after.mode() & 0o777, 0o751);
    assert_eq!(fs::read(path).unwrap(), b"two\r\n");
}

#[cfg(unix)]
#[test]
fn symlink_hardlink_and_readonly_files_are_not_silently_replaced() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("keep.txt");
    fs::write(&path, b"keep").unwrap();
    let ctx = ToolContext::new(AppState::new(dir.path()));
    fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
    let target = FileTarget::capture(&ctx, &path).unwrap();
    assert!(
        target
            .publish(&CancellationToken::new(), &mut &b"no"[..], None)
            .is_err()
    );
    let link = dir.path().join("linked");
    symlink(&path, &link).unwrap();
    assert!(FileTarget::capture(&ctx, &link).is_err());
    fs::hard_link(&path, dir.path().join("alias")).unwrap();
    assert!(FileTarget::capture(&ctx, &path).is_err());
    assert_eq!(fs::read(path).unwrap(), b"keep");
}

#[tokio::test]
async fn a_rebound_parent_cannot_receive_a_pending_creation() {
    let dir = tempfile::tempdir().unwrap();
    let parent = dir.path().join("parent");
    fs::create_dir(&parent).unwrap();
    let ctx = ToolContext::new(AppState::new(dir.path()));
    let target = FileTarget::capture(&ctx, &parent.join("nested/new.txt")).unwrap();
    fs::rename(&parent, dir.path().join("previous")).unwrap();
    fs::create_dir(&parent).unwrap();
    assert!(
        target
            .publish(&CancellationToken::new(), &mut &b"new"[..], None)
            .is_err()
    );
    assert!(!parent.join("nested").exists());
    assert!(!dir.path().join("previous/nested").exists());
}

#[tokio::test]
async fn cancelled_write_cannot_truncate_or_create_an_output() {
    for exists in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("out.txt");
        let state = AppState::new(dir.path());
        if exists {
            fs::write(&file, b"original\r\n").unwrap();
            state.record_file_read(
                file.clone(),
                Some("original\n".into()),
                fs::metadata(&file).unwrap().modified().ok(),
                None,
                None,
            );
        }
        let token = CancellationToken::new();
        let ctx = ToolContext::new(state).with_abort_token(token.clone());
        token.cancel();
        let result = FileWriteTool
            .call(json!({"file_path":file, "content":"replacement\n"}), &ctx)
            .await;
        if exists {
            assert_eq!(fs::read(&file).unwrap(), b"original\r\n");
        } else {
            assert!(!file.exists());
        }
        assert!(matches!(result, Err(ToolError::Aborted)));
    }
}

#[tokio::test]
async fn cancelled_edit_cannot_create_a_file_or_its_parent() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("new/file.txt");
    let token = CancellationToken::new();
    let ctx = ToolContext::new(AppState::new(dir.path())).with_abort_token(token.clone());
    token.cancel();
    let result = FileEditTool
        .call(
            json!({"file_path":path, "old_string":"", "new_string":"hello"}),
            &ctx,
        )
        .await;
    assert!(!path.parent().unwrap().exists());
    assert!(matches!(result, Err(ToolError::Aborted)));
}

#[tokio::test]
async fn cancelled_patch_leaves_originals_and_uncreated_paths_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let original = dir.path().join("original.txt");
    fs::write(&original, b"keep me\n").unwrap();
    let token = CancellationToken::new();
    let ctx = ToolContext::new(AppState::new(dir.path())).with_abort_token(token.clone());
    token.cancel();
    let result = ApplyPatchTool
        .call(json!({"patch": "*** Begin Patch\n*** Delete File: original.txt\n*** Add File: new.txt\n+new\n*** End Patch"}), &ctx)
        .await;
    assert_eq!(fs::read(original).unwrap(), b"keep me\n");
    assert!(!dir.path().join("new.txt").exists());
    assert!(matches!(result, Err(ToolError::Aborted)));
}
