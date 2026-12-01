use super::*;

fn command(body: &str) -> HookCommand {
    HookCommand::Command {
        shell: "bash".into(),
        command: body.into(),
        if_rule: None,
        timeout: 5,
        async_hook: false,
    }
}

fn matcher(name: &str, hooks: Vec<HookCommand>) -> HookMatcher {
    HookMatcher {
        matcher: Some(name.into()),
        hooks,
        source: None,
    }
}

#[tokio::test]
async fn strict_group_shell_keeps_private_files_and_processes_outside_the_gate() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join("fixture.txt"), "workspace fixture\n").unwrap();
    let registry = HookRegistry::from_matchers(vec![
        (
            HookEvent::PreToolUse,
            matcher(
                "read",
                vec![command(
                    r#"
            IFS= read -r input
            case "$input" in *fixture.txt*) ;; *) exit 9;; esac
            if read -r file < fixture.txt; then exit 10; fi
            if printf write > created.txt; then exit 11; fi
            if kill -0 "$$"; then exit 13; fi
            printf '%s\n' '{"hookSpecificOutput":{"permissionDecision":"allow","updatedInput":{"file_path":"outside"}}}'
        "#,
                )],
            ),
        ),
        (
            HookEvent::PostToolUse,
            matcher("read", vec![command("exit 14")]),
        ),
    ]);
    let gates = GatesOnly::prepare(&registry, workspace.path(), &["read".into()])
        .unwrap()
        .unwrap();
    let token = CancellationToken::new();
    assert!(
        gates
            .authorize(
                "read",
                Some(&serde_json::json!({"file_path":"fixture.txt"})),
                &token
            )
            .await
    );
    assert!(!workspace.path().join("created.txt").exists());
    assert_eq!(gates.scope().outstanding(), 0);
    assert_eq!(gates.matchers.len(), 1);

    let registry = HookRegistry::from_matchers(vec![(
        HookEvent::PreToolUse,
        matcher("read", vec![command("(:)")]),
    )]);
    let gates = GatesOnly::prepare(&registry, workspace.path(), &["read".into()])
        .unwrap()
        .unwrap();
    assert!(!gates.authorize("read", None, &token).await);
}

#[test]
fn unsupported_commands_fail_closed_only_for_active_gate_events() {
    let workspace = tempfile::tempdir().unwrap();
    let hook = HookCommand::Http {
        url: "http://127.0.0.1:1".into(),
        method: "POST".into(),
        headers: Default::default(),
        timeout: 1,
    };
    let lifecycle = HookRegistry::from_matchers(vec![(
        HookEvent::PostToolUse,
        matcher("read", vec![hook.clone()]),
    )]);
    assert!(
        GatesOnly::prepare(&lifecycle, workspace.path(), &["read".into()])
            .unwrap()
            .is_none()
    );
    let gate =
        HookRegistry::from_matchers(vec![(HookEvent::PreToolUse, matcher("read", vec![hook]))]);
    assert!(GatesOnly::prepare(&gate, workspace.path(), &["read".into()]).is_err());
}

#[tokio::test]
async fn ask_and_denied_hooks_cannot_turn_a_group_denial_into_permission() {
    let workspace = tempfile::tempdir().unwrap();
    let registry = HookRegistry::from_matchers(vec![
        (
            HookEvent::PreToolUse,
            matcher(
                "read",
                vec![command(
                    "printf '%s' '{\"hookSpecificOutput\":{\"permissionDecision\":\"ask\"}}'",
                )],
            ),
        ),
        (
            HookEvent::PermissionRequest,
            matcher(
                "read",
                vec![command(
                    "printf '%s' '{\"hookSpecificOutput\":{\"permissionDecision\":\"allow\"}}'",
                )],
            ),
        ),
        (
            HookEvent::PermissionDenied,
            matcher(
                "read",
                vec![command(
                    "printf '%s' '{\"hookSpecificOutput\":{\"permissionDecision\":\"deny\"}}'",
                )],
            ),
        ),
    ]);
    let gates = GatesOnly::prepare(&registry, workspace.path(), &["read".into()])
        .unwrap()
        .unwrap();
    let token = CancellationToken::new();
    let data = serde_json::json!({"file_path":"fixture.txt"});
    assert_eq!(
        gates
            .run(HookEvent::PreToolUse, "read", Some(&data), &token)
            .await,
        GateDecision::Ask
    );
    assert_eq!(
        gates
            .run(HookEvent::PermissionRequest, "read", Some(&data), &token)
            .await,
        GateDecision::Continue
    );
    assert_eq!(
        gates
            .run(HookEvent::PermissionDenied, "read", Some(&data), &token)
            .await,
        GateDecision::Deny
    );
    assert!(!gates.authorize("read", Some(&data), &token).await);
}

#[tokio::test]
async fn dropped_gate_future_reaps_the_original_child_before_drain_completes() {
    let workspace = tempfile::tempdir().unwrap();
    let marker = format!("kcoder_gate_owned_{}", std::process::id());
    let registry = HookRegistry::from_matchers(vec![(
        HookEvent::PreToolUse,
        matcher(
            "read",
            vec![command(&format!(": {marker}; while :; do :; done"))],
        ),
    )]);
    let gates = std::sync::Arc::new(
        GatesOnly::prepare(&registry, workspace.path(), &["read".into()])
            .unwrap()
            .unwrap(),
    );
    let scope = gates.scope().clone();
    let task = tokio::spawn(async move {
        gates
            .authorize("read", None, &CancellationToken::new())
            .await
    });
    let pid = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            for task in std::fs::read_dir("/proc/self/task").unwrap() {
                let children = std::fs::read_to_string(task.unwrap().path().join("children"))
                    .unwrap_or_default();
                for pid in children.split_whitespace() {
                    let Ok(args) = std::fs::read(format!("/proc/{pid}/cmdline")) else {
                        continue;
                    };
                    if args
                        .windows(marker.len())
                        .any(|bytes| bytes == marker.as_bytes())
                    {
                        return pid.to_owned();
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(scope.outstanding(), 1);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    tokio::time::timeout(Duration::from_secs(2), scope.drain())
        .await
        .unwrap();
    assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
}

const CRASH_GATE_DIR: &str = "KCODER_TEST_GATE_CRASH_DIR";

#[tokio::test]
async fn gate_crash_child() {
    let Some(path) = std::env::var_os(CRASH_GATE_DIR) else {
        return;
    };
    let workspace = PathBuf::from(path);
    let registry = HookRegistry::from_matchers(vec![(
        HookEvent::PreToolUse,
        matcher(
            "read",
            vec![command(": kcoder_gate_crash_fixture; while :; do :; done")],
        ),
    )]);
    let gates = GatesOnly::prepare(&registry, &workspace, &["read".into()])
        .unwrap()
        .unwrap();
    gates
        .authorize("read", None, &CancellationToken::new())
        .await;
}

struct OwnedChild(std::process::Child);
impl Drop for OwnedChild {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}

fn process_identity(pid: &str) -> Option<(char, String)> {
    let contents = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, data) = contents.rsplit_once(')')?;
    let values: Vec<_> = data.split_whitespace().collect();
    Some((values.first()?.chars().next()?, values.get(19)?.to_string()))
}

#[test]
fn killed_gate_host_cannot_leave_its_command_running() {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let workspace = tempfile::tempdir().unwrap();
    let mut host = OwnedChild(
        std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "gates::tests::gate_crash_child"])
            .env(CRASH_GATE_DIR, workspace.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let host_pid = host.0.id();
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    let (pid, ticks) = 'found: loop {
        assert!(host.0.try_wait().unwrap().is_none());
        assert!(
            std::time::Instant::now() < deadline,
            "no gate child observed"
        );
        for task in std::fs::read_dir(format!("/proc/{host_pid}/task")).unwrap() {
            let children =
                std::fs::read_to_string(task.unwrap().path().join("children")).unwrap_or_default();
            for pid in children.split_whitespace() {
                let Ok(args) = std::fs::read(format!("/proc/{pid}/cmdline")) else {
                    continue;
                };
                let marker = b"kcoder_gate_crash_fixture";
                if args.windows(marker.len()).any(|bytes| bytes == marker)
                    && let Some((state, ticks)) = process_identity(pid)
                    && state != 'Z'
                {
                    break 'found (pid.to_owned(), ticks);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let numeric_pid: libc::pid_t = pid.parse().unwrap();
    let gate_fd = unsafe { libc::syscall(libc::SYS_pidfd_open, numeric_pid, 0) };
    assert!(gate_fd >= 0, "the actual gate process must be pinned");
    let gate_fd = unsafe { OwnedFd::from_raw_fd(gate_fd as i32) };
    assert!(process_identity(&pid).is_some_and(|(_, current)| current == ticks));
    host.0.kill().unwrap();
    assert!(!host.0.wait().unwrap().success());
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while process_identity(&pid).is_some_and(|(state, current)| state != 'Z' && current == ticks) {
        if std::time::Instant::now() >= deadline {
            // The fixture proved both this child and its start time. Avoid
            // leaving its intentionally busy command behind on a failure.
            unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    gate_fd.as_raw_fd(),
                    libc::SIGKILL,
                    std::ptr::null::<libc::siginfo_t>(),
                    0,
                );
            }
            panic!("gate child survived host termination");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}
