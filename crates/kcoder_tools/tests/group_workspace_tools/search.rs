//! Strict `glob` and `grep` semantics, filters, pagination and coverage reporting.
use super::support::*;
use kcoder_tools::ToolError;
use serde_json::json;

fn tree(fixture: &Fixture) {
    fixture.write("src/lib.rs", "fn alpha() {}\nfn beta() {}\n// TODO one\n");
    fixture.write(
        "src/nested/mod.rs",
        "struct Alpha;\nlet x = 1;\nTODO two\nlast\n",
    );
    fixture.write("docs/readme.md", "Alpha docs\nmulti\nline\n");
    fixture.write("bin.dat", b"TODO\0binary");
    fixture.write(".git/config", "TODO in vcs");
    fixture.write("target/out.rs", "TODO generated");
}

#[tokio::test]
async fn glob_returns_files_with_filters_counts_and_explicit_tier_refusals() {
    let fixture = Fixture::new();
    tree(&fixture);
    std::fs::create_dir_all(fixture.root.join("empty.rs.d")).unwrap();
    let ctx = fixture.strict(&[]);
    let before = fixture.tree();

    let paths = call("glob", json!({"pattern": "**/*.rs"}), &ctx)
        .await
        .unwrap();
    assert!(!paths.is_error);
    let text = text(&paths);
    assert!(
        text.starts_with("Matched 2 files sorted by modification time:\n"),
        "{text}"
    );
    assert!(
        text.contains("src/lib.rs") && text.contains("src/nested/mod.rs"),
        "{text}"
    );
    assert!(!text.contains("target") && !text.contains(".git"));

    let scoped = call(
        "glob",
        json!({"pattern": "*.rs", "path": "src/nested"}),
        &ctx,
    )
    .await
    .unwrap();
    assert!(super::support::text(&scoped).contains("src/nested/mod.rs"));
    let limited = call("glob", json!({"pattern": "**/*", "limit": 1}), &ctx)
        .await
        .unwrap();
    assert!(super::support::text(&limited).contains("showing first 1"));
    let count = call(
        "glob",
        json!({"pattern": "**/*", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    assert!(
        super::support::text(&count).contains("matched_files: 4\ncomplete: true"),
        "{}",
        super::support::text(&count)
    );
    let none = call("glob", json!({"pattern": "**/*.zig"}), &ctx)
        .await
        .unwrap();
    assert_eq!(super::support::text(&none), "No files matched.");

    for budget in ["expanded", "large"] {
        let refused = call(
            "glob",
            json!({"pattern": "*", "path": "src", "scan_budget": budget}),
            &ctx,
        )
        .await
        .unwrap();
        assert!(
            refused.is_error
                && super::support::text(&refused).contains("not available in a group workspace")
        );
    }
    let over = call("glob", json!({"pattern": "*", "limit": 101}), &ctx)
        .await
        .unwrap();
    assert!(over.is_error);
    let invalid = call("glob", json!({"pattern": "a[", "path": "src"}), &ctx).await;
    assert!(matches!(invalid, Err(ToolError::InvalidInput(_))));
    let file_base = call("glob", json!({"pattern": "*", "path": "src/lib.rs"}), &ctx)
        .await
        .unwrap();
    assert!(file_base.is_error);
    assert_eq!(fixture.tree(), before);
}

#[tokio::test]
async fn non_utf8_names_are_reported_as_incomplete_not_relabelled() {
    use std::os::unix::ffi::OsStrExt;
    let fixture = Fixture::new();
    fixture.write("ok.txt", "needle");
    let name = std::ffi::OsStr::from_bytes(b"bad\xff.txt");
    std::fs::write(fixture.root.join(name), "needle").unwrap();
    let ctx = fixture.strict(&[]);
    let count = call(
        "glob",
        json!({"pattern": "*", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    let text = text(&count);
    assert!(
        count.is_error && text.contains("complete: false") && text.contains("non-UTF-8"),
        "{text}"
    );
    let files = call("grep", json!({"pattern": "needle"}), &ctx)
        .await
        .unwrap();
    let files_text = super::support::text(&files);
    assert!(files.is_error && files_text.contains("ok.txt"));
    assert!(
        !files_text.contains('\u{FFFD}'),
        "no lossy relabelling: {files_text}"
    );
}

#[tokio::test]
async fn grep_modes_options_and_pagination_match_the_ordinary_shapes() {
    let fixture = Fixture::new();
    tree(&fixture);
    let ctx = fixture.strict(&[]);

    let files = call("grep", json!({"pattern": "TODO"}), &ctx)
        .await
        .unwrap();
    let text = text(&files);
    assert!(!files.is_error, "{text}");
    assert!(text.starts_with("Found 2 files"), "{text}");
    assert!(!text.contains("bin.dat") && !text.contains(".git") && !text.contains("target"));

    let content = call(
        "grep",
        json!({"pattern": "TODO", "output_mode": "content", "path": "src/nested"}),
        &ctx,
    )
    .await
    .unwrap();
    assert_eq!(
        super::support::text(&content),
        "src/nested/mod.rs:3:TODO two"
    );
    let context = call(
        "grep",
        json!({"pattern": "TODO", "output_mode": "content", "path": "src", "-C": 1, "-n": true}),
        &ctx,
    )
    .await
    .unwrap();
    let context = super::support::text(&context);
    assert!(context.contains("src/lib.rs:2-fn beta() {}\nsrc/lib.rs:3:// TODO one\n--\nsrc/nested/mod.rs:2-let x = 1;"), "{context}");
    let no_numbers = call(
        "grep",
        json!({"pattern": "two", "output_mode": "content", "-n": false, "path": "src"}),
        &ctx,
    )
    .await
    .unwrap();
    assert_eq!(
        super::support::text(&no_numbers),
        "src/nested/mod.rs:TODO two"
    );
    let insensitive = call(
        "grep",
        json!({"pattern": "alpha", "-i": true, "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    let insensitive = super::support::text(&insensitive);
    assert!(
        insensitive.contains("Found 3 total occurrences across 3 files"),
        "{insensitive}"
    );
    let multiline = call(
        "grep",
        json!({"pattern": "multi.line", "multiline": true, "output_mode": "content"}),
        &ctx,
    )
    .await
    .unwrap();
    assert_eq!(
        super::support::text(&multiline),
        "docs/readme.md:2:multi\ndocs/readme.md:3:line"
    );
    let typed = call("grep", json!({"pattern": "Alpha", "type": "rust"}), &ctx)
        .await
        .unwrap();
    assert!(
        super::support::text(&typed).contains("src/nested/mod.rs")
            && !super::support::text(&typed).contains("readme")
    );
    let globbed = call("grep", json!({"pattern": "Alpha", "glob": "*.md"}), &ctx)
        .await
        .unwrap();
    assert!(
        super::support::text(&globbed).contains("docs/readme.md")
            && !super::support::text(&globbed).contains(".rs")
    );
    let negated = call("grep", json!({"pattern": "TODO", "glob": "!nested"}), &ctx)
        .await
        .unwrap();
    assert!(!super::support::text(&negated).contains("nested"));
    let explicit = call(
        "grep",
        json!({"pattern": "beta", "path": "src/lib.rs", "output_mode": "content"}),
        &ctx,
    )
    .await
    .unwrap();
    // Like ripgrep, one explicitly named file is shown without its name.
    assert_eq!(super::support::text(&explicit), "2:fn beta() {}");

    let page = call(
        "grep",
        json!({"pattern": ".", "output_mode": "content", "path": "src", "head_limit": 2, "offset": 1}),
        &ctx,
    )
    .await
    .unwrap();
    let page = super::support::text(&page);
    assert!(
        page.contains("src/lib.rs:2:fn beta() {}\nsrc/lib.rs:3:// TODO one"),
        "{page}"
    );
    assert!(
        page.contains("[Showing results with pagination = limit: 2, offset: 1]"),
        "{page}"
    );
    let none = call(
        "grep",
        json!({"pattern": "zzz-no-match", "path": "src"}),
        &ctx,
    )
    .await
    .unwrap();
    assert!(!none.is_error);
    assert_eq!(super::support::text(&none), "No files found");

    for invalid in [
        json!({"pattern": "(unclosed"}),
        json!({"pattern": "x", "type": "no-such-type"}),
        json!({"pattern": "x", "glob": "a[" }),
        json!({"pattern": "x", "path": "../outside"}),
        json!({"pattern": "x", "head_limit": 0}),
    ] {
        let result = call("grep", invalid.clone(), &ctx).await;
        assert!(
            matches!(result, Err(ToolError::InvalidInput(_)))
                || result.as_ref().is_ok_and(|o| o.is_error),
            "{invalid}"
        );
    }
}

#[tokio::test]
async fn incomplete_coverage_never_claims_an_exhaustive_count_or_no_match() {
    let fixture = Fixture::new();
    fixture.write("a.txt", "needle");
    let target = fixture.write("b.txt", "other");
    std::fs::hard_link(&target, fixture.root.join("c.txt")).unwrap();
    let ctx = fixture.strict(&[]);
    let count = call(
        "grep",
        json!({"pattern": "needle", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    let text = text(&count);
    assert!(
        count.is_error && text.contains("No exact total is available"),
        "{text}"
    );
    assert!(!text.contains("Found"), "{text}");
    let none = call("grep", json!({"pattern": "zzz"}), &ctx).await.unwrap();
    let none = super::support::text(&none);
    assert!(
        none.contains("does not establish that no match exists"),
        "{none}"
    );
    let complete = call(
        "grep",
        json!({"pattern": "needle", "path": "a.txt", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    assert!(
        !complete.is_error
            && super::support::text(&complete).contains("Found 1 total occurrence across 1 file")
    );
}

#[tokio::test]
async fn broad_unscoped_pattern_is_refused_over_a_large_verified_inventory() {
    let fixture = Fixture::new();
    for index in 0..501 {
        fixture.write(&format!("many/f{index}.txt"), "x");
    }
    let ctx = fixture.strict(&[]);
    let refused = call("grep", json!({"pattern": ".*"}), &ctx).await.unwrap();
    assert!(refused.is_error && text(&refused).contains("Refusing to run an unbounded grep"));
    let scoped = call(
        "grep",
        json!({"pattern": ".*", "path": "many", "output_mode": "count"}),
        &ctx,
    )
    .await
    .unwrap();
    assert!(!scoped.is_error, "{}", text(&scoped));
    assert!(text(&scoped).contains("across 501 files"));
}

#[tokio::test]
async fn cancellation_is_a_lifecycle_outcome_and_settles_the_scope() {
    let fixture = Fixture::new();
    for index in 0..2_000 {
        fixture.write(
            &format!("bulk/d{}/f{index}.txt", index % 40),
            "needle line\n",
        );
    }
    let base = fixture.strict(&[]);
    let scope = base.group_workspace_io_scope().unwrap().clone();
    let mut token = tokio_util::sync::CancellationToken::new();
    for tool in ["grep", "glob", "read"] {
        // A fresh turn token per call; clones keep the same I/O scope.
        token = tokio_util::sync::CancellationToken::new();
        let ctx = base.clone().with_abort_token(token.clone());
        let input = match tool {
            "read" => json!({"file_path": "bulk/d0/f0.txt"}),
            "grep" => json!({"pattern": "needle", "path": "bulk"}),
            _ => json!({"pattern": "**/*", "path": "bulk"}),
        };
        let call = call(tool, input, &ctx);
        let cancel = async {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            token.cancel();
        };
        let (result, ()) = tokio::join!(call, cancel);
        // A tiny read may finish before the cancel; a search over 2,000 files does not.
        if tool != "read" {
            assert!(
                matches!(result, Err(ToolError::Aborted)),
                "{tool}: {result:?}"
            );
        }
        assert_eq!(
            scope.outstanding(),
            0,
            "{tool}: work settled before returning"
        );
    }
    let after = call(
        "read",
        json!({"file_path": "bulk/d0/f0.txt"}),
        &base.clone().with_abort_token(token),
    )
    .await;
    assert!(matches!(after, Err(ToolError::Aborted)));
    let usable = call("read", json!({"file_path": "bulk/d0/f0.txt"}), &base).await;
    assert!(usable.is_ok_and(|output| !output.is_error));
    scope.close_and_drain().await;
    let refused = call("read", json!({"file_path": "bulk/d0/f0.txt"}), &base).await;
    assert!(matches!(refused, Err(ToolError::Execution(message)) if message.contains("closed")));
    let closed = call(
        "read",
        json!({"file_path": "bulk/d0/f0.txt"}),
        &fixture.strict(&[]),
    )
    .await;
    assert!(closed.is_ok(), "an independent context is unaffected");
}
