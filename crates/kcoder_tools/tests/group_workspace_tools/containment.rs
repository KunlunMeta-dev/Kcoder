//! Strict paths never leave the bound root, never follow links or hard links, and never
//! reveal outside paths or content. Ordinary contexts are positive controls.
use super::support::*;
use kcoder_tools::ToolError;
use serde_json::json;

fn links(fixture: &Fixture) {
    std::os::unix::fs::symlink(
        fixture.outside.join("secret.txt"),
        fixture.root.join("leaf-link.txt"),
    )
    .unwrap();
    std::os::unix::fs::symlink(&fixture.outside, fixture.root.join("dir-link")).unwrap();
    std::fs::hard_link(
        fixture.outside.join("secret.txt"),
        fixture.root.join("hard.txt"),
    )
    .unwrap();
}

#[tokio::test]
async fn strict_read_refuses_every_escape_without_leaking() {
    let fixture = Fixture::new();
    links(&fixture);
    fixture.write("private/key.txt", SENTINEL);
    let ctx = fixture.strict(&["private", "future"]);
    let outside = fixture.outside.join("secret.txt").display().to_string();
    let traversal = format!("{}/../outside/secret.txt", fixture.root.display());
    for (path, invalid_input) in [
        (outside.as_str(), true),
        (traversal.as_str(), true),
        ("../outside/secret.txt", true),
        ("~/secret.txt", true),
        ("leaf-link.txt", false),
        ("dir-link/secret.txt", false),
        ("hard.txt", false),
        ("private/key.txt", false),
    ] {
        let result = call("read", json!({"file_path": path}), &ctx).await;
        assert_no_leak(&result, &fixture);
        match result {
            Err(ToolError::InvalidInput(_)) => assert!(invalid_input, "{path}"),
            Ok(output) => assert!(!invalid_input && output.is_error, "{path}"),
            Err(other) => panic!("{path}: unexpected {other:?}"),
        }
    }
    // A denied path created after the capability was built is still refused.
    fixture.write("future/late.txt", SENTINEL);
    let late = call("read", json!({"file_path": "future/late.txt"}), &ctx).await;
    assert_no_leak(&late, &fixture);
    assert!(late.unwrap().is_error);

    // Positive control: the ordinary path really reaches the outside content.
    let ordinary = call(
        "read",
        json!({"file_path": "leaf-link.txt"}),
        &fixture.ordinary(),
    )
    .await
    .unwrap();
    assert!(text(&ordinary).contains(SENTINEL));
}

#[tokio::test]
async fn strict_search_never_lists_or_reads_escapes_or_denied_entries() {
    let fixture = Fixture::new();
    links(&fixture);
    fixture.write("src/visible.txt", "needle visible");
    fixture.write("private/key.txt", format!("needle {SENTINEL}"));
    let ctx = fixture.strict(&["private", "future"]);
    fixture.write("future/late.txt", format!("needle {SENTINEL}"));

    let glob = call("glob", json!({"pattern": "**/*.txt"}), &ctx).await;
    assert_no_leak(&glob, &fixture);
    let glob = text(&glob.unwrap());
    assert!(glob.contains("src/visible.txt"), "{glob}");
    for hidden in ["private", "future", "leaf-link", "dir-link"] {
        assert!(!glob.contains(hidden), "{hidden}: {glob}");
    }
    let grep = call(
        "grep",
        json!({"pattern": "needle", "output_mode": "content"}),
        &ctx,
    )
    .await;
    assert_no_leak(&grep, &fixture);
    let grep = grep.unwrap();
    // hard.txt is an eligible file that strict mode cannot read: the result is partial.
    assert!(grep.is_error, "{}", text(&grep));
    assert!(text(&grep).contains("src/visible.txt:1:needle visible"));
    assert!(text(&grep).contains("Incomplete"));

    let outside = fixture.outside.display().to_string();
    for (tool, pattern) in [("glob", "*"), ("grep", "needle")] {
        let result = call(tool, json!({"pattern": pattern, "path": outside}), &ctx).await;
        assert_no_leak(&result, &fixture);
        assert!(matches!(result, Err(ToolError::InvalidInput(_))), "{tool}");
        let result = call(tool, json!({"pattern": pattern, "path": "dir-link"}), &ctx).await;
        assert_no_leak(&result, &fixture);
        assert!(result.unwrap().is_error, "{tool}");
    }

    // Positive control: ordinary grep follows nothing but does read the hard link.
    let ordinary = call(
        "grep",
        json!({"pattern": "OUTSIDE-SENTINEL", "path": "hard.txt"}),
        &fixture.ordinary(),
    )
    .await
    .unwrap();
    assert!(text(&ordinary).contains("hard.txt"), "{}", text(&ordinary));
}

#[tokio::test]
async fn relative_paths_are_parsed_against_the_root_not_the_session_cwd() {
    let fixture = Fixture::new();
    // The strict context's cwd is the parent of the root; `outside/secret.txt` exists
    // relative to that cwd but not below the root.
    let ctx = fixture.strict(&[]);
    let result = call("read", json!({"file_path": "outside/secret.txt"}), &ctx).await;
    assert_no_leak(&result, &fixture);
    let output = result.unwrap();
    assert!(output.is_error && text(&output).contains("does not exist in the group workspace"));
}
