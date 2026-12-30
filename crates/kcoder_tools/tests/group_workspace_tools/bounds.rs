//! Exact whole-output caps, pruning before descent and CPU-heavy cancellation drains.
use super::support::*;
use kcoder_tools::ToolError;
use serde_json::json;
use std::time::Duration;

#[tokio::test]
async fn every_strict_text_result_fits_the_exact_output_cap() {
    let fixture = Fixture::new();
    fixture.write("one.rs", "ok\n");
    let deep = format!("{}/file.txt", ["very-long-directory-name"; 8].join("/"));
    fixture.write(&deep, "a\nb\nc\n");
    fixture.write(
        "nb.ipynb",
        r#"{"cells":[{"cell_type":"code","source":["print(1)"],"outputs":[{"text":"1"}]}]}"#,
    );
    for cap in [1usize, 8, 13, 64, 200] {
        let ctx = fixture
            .strict(&[])
            .with_output_limits(cap, cap / 2, cap / 4);
        for (tool, input) in [
            ("read", json!({"file_path": "one.rs"})),
            ("read", json!({"file_path": deep, "offset": 2, "limit": 1})),
            ("read", json!({"file_path": "nb.ipynb"})),
            ("read", json!({"file_path": "missing.txt"})),
            ("read", json!({"file_path": "doc.pdf"})),
            ("glob", json!({"pattern": "**/*"})),
            ("glob", json!({"pattern": "*", "scan_budget": "large"})),
            ("grep", json!({"pattern": "ok|a", "output_mode": "content"})),
            ("grep", json!({"pattern": "ok", "output_mode": "count"})),
        ] {
            let output = call(tool, input.clone(), &ctx).await.unwrap();
            let text = text(&output);
            assert!(
                text.len() <= cap,
                "{tool} {input} cap {cap}: {} bytes",
                text.len()
            );
        }
        // Raw data is never truncated: it fails instead.
        let raw = call("read", json!({"file_path": deep, "format": "raw"}), &ctx).await;
        if cap < 6 {
            assert!(matches!(raw, Err(ToolError::Execution(_))), "cap {cap}");
        } else {
            assert_eq!(text(&raw.unwrap()), "a\nb\nc\n");
        }
    }
    // The body alone exceeds the cap, whatever the temporary root length is.
    fixture.write("long.txt", "0123456789".repeat(20));
    let small = fixture.strict(&[]).with_output_limits(64, 32, 16);
    let numbered = call("read", json!({"file_path": "long.txt"}), &small)
        .await
        .unwrap();
    let truncated = text(&numbered);
    assert!(truncated.len() <= 64, "{} bytes", truncated.len());
    assert!(truncated.ends_with("[truncated]"), "{truncated}");
    // Below the cap nothing is truncated or marked.
    let raw = call(
        "read",
        json!({"file_path": "one.rs", "format": "raw"}),
        &small,
    )
    .await
    .unwrap();
    assert_eq!(text(&raw), "ok\n");
    let roomy = fixture.strict(&[]).with_output_limits(4096, 2048, 1024);
    let intact = call("read", json!({"file_path": "long.txt"}), &roomy)
        .await
        .unwrap();
    let intact = text(&intact);
    assert!(intact.ends_with(&"0123456789".repeat(20)), "{intact}");
    assert!(!intact.contains("[truncated]"));
}

#[tokio::test]
async fn excluded_directories_are_pruned_before_any_child_is_listed() {
    let fixture = Fixture::new();
    fixture.write("one.rs", "fn main() {}\n");
    for index in 0..1_000 {
        fixture.write(&format!("target/gen{index}.rs"), "generated\n");
    }
    fixture.write(".git/objects/blob.rs", "vcs\n");
    let ctx = fixture.strict(&[]);
    let capability = ctx.group_workspace_read().unwrap().clone();
    let before = capability.counters();
    let count = call(
        "glob",
        json!({"pattern": "**/*.rs", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    assert_eq!(
        text(&count),
        "matched_files: 1\ncomplete: true\nscan_budget: default"
    );
    let after = capability.counters();
    // Two passes over the root's names only (one.rs, target, .git, src).
    assert!(
        after.names_listed - before.names_listed <= 16,
        "pruned children were listed: {:?} -> {:?}",
        before,
        after
    );
    let grep_before = capability.counters();
    let grep = call("grep", json!({"pattern": "generated|vcs"}), &ctx)
        .await
        .unwrap();
    assert_eq!(text(&grep), "No files found");
    let grep_after = capability.counters();
    assert!(grep_after.names_listed - grep_before.names_listed <= 16);
    assert_eq!(
        grep_after.file_opens,
        grep_before.file_opens + 1,
        "only one.rs is opened; no pruned file"
    );
    // An explicitly selected generated directory is searched, like the ordinary tools.
    let explicit = call(
        "glob",
        json!({"pattern": "*.rs", "path": "target", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    assert!(
        text(&explicit).starts_with("matched_files: 1000\ncomplete: true"),
        "{}",
        text(&explicit)
    );
}

#[tokio::test]
async fn a_tree_that_would_exhaust_the_entry_budget_without_pruning_stays_complete() {
    let fixture = Fixture::new();
    fixture.write("src/lib.rs", "needle\n");
    let modules = fixture.root.join("node_modules/pkg");
    std::fs::create_dir_all(&modules).unwrap();
    for index in 0..50_001 {
        std::fs::write(modules.join(format!("m{index}.js")), b"").unwrap();
    }
    let ctx = fixture.strict(&[]);
    let count = call(
        "glob",
        json!({"pattern": "**/*", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    assert_eq!(
        text(&count),
        "matched_files: 1\ncomplete: true\nscan_budget: default"
    );
    let grep = call(
        "grep",
        json!({"pattern": "needle", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    assert!(!grep.is_error, "{}", text(&grep));
}

/// A content search that takes seconds of CPU after the read: matching and rendering
/// must observe a scope close and the drain must finish.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cpu_heavy_search_observes_close_and_outer_abort_and_drains() {
    let fixture = Fixture::new();
    fixture.write("many.txt", "x\n".repeat(4_000_000));
    for abort_outer in [false, true] {
        let ctx = fixture.strict(&[]);
        let peer = fixture.strict(&[]);
        let scope = ctx.group_workspace_io_scope().unwrap().clone();
        let task_ctx = ctx.clone();
        let task = tokio::spawn(async move {
            call(
                "grep",
                json!({"pattern": "x", "output_mode": "content", "context": 100_000}),
                &task_ctx,
            )
            .await
        });
        while scope.outstanding() == 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(scope.outstanding(), 1, "still running when closed");
        if abort_outer {
            task.abort();
        }
        tokio::time::timeout(Duration::from_secs(2), scope.close_and_drain())
            .await
            .expect("owned work drained");
        assert_eq!(scope.outstanding(), 0);
        let result = task.await;
        if abort_outer {
            assert!(result.unwrap_err().is_cancelled());
        } else {
            assert!(
                matches!(result.unwrap(), Err(ToolError::Aborted)),
                "no late success"
            );
        }
        let usable = call("read", json!({"file_path": "many.txt", "limit": 1}), &peer).await;
        assert!(
            usable.is_ok_and(|output| !output.is_error),
            "peer unaffected"
        );
    }
}
