use crate::tool_file_observation::ShellFileSnapshotPurpose;

#[test]
fn shell_snapshot_diff_reports_created_modified_and_deleted_paths() {
    let mut before = HashMap::new();
    before.insert(
        "modified.txt".to_string(),
        FileSnapshotEntry {
            len: 1,
            modified_ns: 10,
        },
    );
    before.insert(
        "deleted.txt".to_string(),
        FileSnapshotEntry {
            len: 2,
            modified_ns: 20,
        },
    );

    let mut after = HashMap::new();
    after.insert(
        "modified.txt".to_string(),
        FileSnapshotEntry {
            len: 3,
            modified_ns: 30,
        },
    );
    after.insert(
        "created.txt".to_string(),
        FileSnapshotEntry {
            len: 4,
            modified_ns: 40,
        },
    );

    let (paths, truncated) = changed_snapshot_paths(&before, &after);
    assert_eq!(
        paths,
        vec![
            "created.txt".to_string(),
            "deleted.txt".to_string(),
            "modified.txt".to_string()
        ]
    );
    assert!(!truncated);
}

#[test]
fn file_observation_uses_path_arguments_and_patch_targets() {
    let workspace = tempfile::tempdir().unwrap();
    for path in ["real.txt", "nested.txt", "body.txt"] {
        fs::write(workspace.path().join(path), "fixture\n").unwrap();
    }
    let input = serde_json::json!({
        "file_path": "real.txt",
        "content": "body.txt",
        "options": {"paths": ["nested.txt", "real.txt", "missing.txt"]},
    });
    assert_eq!(
        collect_touched_paths("write", &input, workspace.path()),
        ["real.txt", "nested.txt"]
    );
    let patch = serde_json::json!({
        "patch":"*** Begin Patch\n*** Update File: real.txt\n@@\n-fixture\n+changed\n*** End Patch"
    });
    assert_eq!(
        collect_touched_paths("apply_patch", &patch, workspace.path()),
        ["real.txt"]
    );
}

#[test]
fn file_snapshots_remain_enabled_for_hooks_and_memory_observers() {
    let workspace = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(workspace.path()).build_with_profile_directory();
    let input = serde_json::json!({"command": "Set-Content -LiteralPath notes.txt -Value change"});
    let purpose = |engine: &QueryEngine| {
        engine.shell_file_snapshot_purpose("PowerShell", &kcoder_tools::PowerShellTool, &input)
    };
    assert_eq!(purpose(&engine), Some(ShellFileSnapshotPurpose::Memory));
    engine.settings.write().unwrap().auto_tool_memory_enabled = false;
    assert_eq!(purpose(&engine), None);
    engine.settings.write().unwrap().auto_tool_memory_enabled = true;
    engine.settings.write().unwrap().memory.skip_tools = vec!["PowerShell".into()];
    assert_eq!(purpose(&engine), None);
    engine.settings.write().unwrap().memory.skip_tools.clear();
    assert_eq!(purpose(&engine), Some(ShellFileSnapshotPurpose::Memory));

    let mut isolated = engine.with_memory_write_policy(crate::agent::ForkMemoryPolicy::NoMemory);
    assert_eq!(purpose(&isolated), None);
    isolated.hook_registry = kcoder_hooks::HookRegistry::from_matchers(vec![(
        kcoder_hooks::HookEvent::FileChanged,
        kcoder_hooks::HookMatcher {
            matcher: Some("notes.txt".into()),
            source: None,
            hooks: vec![kcoder_hooks::HookCommand::InvalidConfiguration {
                message: "fixture action".into(),
            }],
        },
    )]);
    assert_eq!(
        purpose(&isolated),
        Some(ShellFileSnapshotPurpose::FileChangedHook)
    );
}

#[test]
fn shell_file_change_tracking_skips_background_but_tracks_git_helpers() {
    assert!(should_track_shell_file_changes(
        "bash",
        &kcoder_tools::BashTool,
        &serde_json::json!({"command": "touch a"})
    ));
    assert!(!should_track_shell_file_changes(
        "bash",
        &kcoder_tools::BashTool,
        &serde_json::json!({"command": "touch a", "run_in_background": true})
    ));
    assert!(!should_track_shell_file_changes(
        "read",
        &kcoder_tools::FileReadTool,
        &serde_json::json!({"file_path": "a"})
    ));
    assert!(should_track_shell_file_changes(
        "bash",
        &kcoder_tools::BashTool,
        &serde_json::json!({"command": "git status"})
    ));
}

#[cfg(any(target_os = "linux", windows))]
#[test]
fn shell_file_change_tracking_skips_proven_read_only_commands() {
    #[cfg(target_os = "linux")]
    let (tool, name, commands): (&dyn kcoder_tools::Tool, &str, &[&str]) = (
        &kcoder_tools::BashTool,
        "bash",
        &["pwd", "cat notes.txt | head -n 1", "sed -n '1p' notes.txt"],
    );
    #[cfg(windows)]
    let (tool, name, commands): (&dyn kcoder_tools::Tool, &str, &[&str]) = (
        &kcoder_tools::PowerShellTool,
        "PowerShell",
        &[
            "Get-Content -LiteralPath notes.txt",
            "Get-ChildItem . | Select-Object Name,Length",
            "Test-Path -LiteralPath notes.txt",
            "Get-Location; Get-Date",
        ],
    );
    for command in commands {
        assert!(
            !should_track_shell_file_changes(name, tool, &serde_json::json!({"command": command})),
            "read-only inspection must not scan the workspace: {name}: {command}"
        );
    }
}

#[test]
fn shell_file_change_tracking_keeps_powershell_mutations_and_unknown_commands() {
    for command in [
        "Set-Content notes.txt changed",
        "Get-Content source.txt | Set-Content notes.txt",
        "Get-ChildItem .; Remove-Item notes.txt",
        "Get-Content source.txt > notes.txt",
        "Write-Output (Remove-Item notes.txt)",
        "Write-Output (& { Remove-Item notes.txt })",
        "Get-EvilThing -Run payload",
        "Get-Location; Invoke-UnknownOperation",
        "python script.py",
        "git status",
    ] {
        assert!(
            should_track_shell_file_changes(
                "PowerShell",
                &kcoder_tools::PowerShellTool,
                &serde_json::json!({"command": command})
            ),
            "mutation or unknown behavior must retain file tracking: {command}"
        );
    }
    assert!(should_track_shell_file_changes(
        "PowerShell",
        &kcoder_tools::PowerShellTool,
        &serde_json::json!({})
    ));
    assert!(!should_track_shell_file_changes(
        "PowerShell",
        &kcoder_tools::PowerShellTool,
        &serde_json::json!({"command": "Set-Content notes.txt changed", "run_in_background": true})
    ));
}

#[cfg(any(target_os = "linux", windows))]
#[tokio::test]
#[ignore = "Creates an owned 6000-file workspace to measure metadata-scan overhead"]
async fn powershell_read_only_snapshot_overhead_measurement() {
    let workspace = tempfile::tempdir().unwrap();
    for index in 0..6000 {
        fs::write(
            workspace.path().join(format!("file-{index}.txt")),
            "fixture",
        )
        .unwrap();
    }
    let started = std::time::Instant::now();
    for _ in 0..2 {
        let snapshot = snapshot_files_async(
            workspace.path().to_path_buf(),
            ShellFileSnapshotPurpose::FileChangedHook,
        )
        .await
        .unwrap();
        assert_eq!(snapshot.len(), 6000);
    }
    let old_scan_time = started.elapsed();
    let started = std::time::Instant::now();
    #[cfg(target_os = "linux")]
    let (name, tool, command): (&str, &dyn kcoder_tools::Tool, &str) =
        ("bash", &kcoder_tools::BashTool, "cat file-0.txt");
    #[cfg(windows)]
    let (name, tool, command): (&str, &dyn kcoder_tools::Tool, &str) = (
        "PowerShell",
        &kcoder_tools::PowerShellTool,
        "Get-Content -LiteralPath file-0.txt",
    );
    let input = serde_json::json!({"command": command});
    let mut scan_count = 0;
    if should_track_shell_file_changes(name, tool, &input) {
        for _ in 0..2 {
            snapshot_files_async(
                workspace.path().to_path_buf(),
                ShellFileSnapshotPurpose::FileChangedHook,
            )
            .await
            .unwrap();
            scan_count += 1;
        }
    }
    let optimized_time = started.elapsed();
    assert_eq!(scan_count, 0);
    eprintln!(
        "snapshot-path measurement only; host={}; files=6000; old_scans=2; old_ms={:.3}; optimized_scans=0; optimized_ms={:.3}; not a shell process benchmark",
        std::env::consts::OS,
        old_scan_time.as_secs_f64() * 1000.0,
        optimized_time.as_secs_f64() * 1000.0,
    );
}

#[test]
fn shell_tool_timeout_defaults_to_settings_and_is_injected() {
    let settings = Settings::default();
    for name in ["bash", "PowerShell"] {
        let mut input = serde_json::json!({"command": "cargo test"});

        let timeout = effective_tool_timeout_ms(
            name,
            &mut input,
            settings.tool_limits.execution_timeout_ms[name],
        );

        assert_eq!(timeout, 1_800_000);
        assert_eq!(input["timeout"], serde_json::json!(1_800_000));
    }
}

#[test]
fn blocking_agent_and_goal_verifier_tools_are_not_wrapped_in_generic_tool_timeout() {
    let settings = Settings::default();
    for name in ["spawn_agent", "explore_agent", "PlanAgent", "update_goal"] {
        let mut input = serde_json::json!({"message": "delegated task"});
        assert_eq!(
            effective_tool_timeout_ms(name, &mut input, settings.tool_timeout_ms),
            0
        );
    }
}

#[test]
fn shell_tool_timeout_honors_explicit_timeout_without_global_cap() {
    let settings = Settings {
        tool_timeout_ms: 120_000,
        ..Settings::default()
    };
    let mut input = serde_json::json!({"command": "cargo test", "timeout": 900000});

    let timeout = effective_tool_timeout_ms("bash", &mut input, settings.tool_timeout_ms);

    assert_eq!(timeout, 900_000);
    assert_eq!(input["timeout"], serde_json::json!(900_000));
}

#[test]
fn shell_tool_timeout_default_settings_do_not_cap_explicit_timeout() {
    let settings = Settings::default();
    let mut input = serde_json::json!({"command": "cargo test", "timeout": 120000});

    let timeout = effective_tool_timeout_ms("bash", &mut input, settings.tool_timeout_ms);

    assert_eq!(timeout, 120_000);
    assert_eq!(input["timeout"], serde_json::json!(120_000));
}
