//! Strict `read`: rendering from verified snapshots, limits, PDF refusal and evidence.
use super::support::*;
use kcoder_tools::ToolError;
use serde_json::json;

#[tokio::test]
async fn text_reads_render_numbered_raw_ranges_and_encodings_from_snapshot_bytes() {
    let fixture = Fixture::new();
    fixture.write("src/nested/a.txt", "one\ntwo\nthree\n");
    fixture.write("bom.txt", b"\xEF\xBB\xBFbom text\n");
    fixture.write("utf16.txt", b"\xFF\xFEh\0i\0\n\0");
    fixture.write("gbk.txt", b"\xD6\xD0\xCE\xC4\n");
    fixture.write("empty.txt", b"");
    let ctx = fixture.strict(&[]);
    let before = fixture.tree();

    let numbered = call("read", json!({"file_path": "src/nested/a.txt"}), &ctx)
        .await
        .unwrap();
    let text = text(&numbered);
    assert!(text.contains("     2\ttwo"), "{text}");
    assert!(text.contains(&fixture.root.join("src/nested/a.txt").display().to_string()));

    let absolute = fixture.root.join("src/nested/a.txt").display().to_string();
    let raw = call(
        "read",
        json!({"file_path": absolute, "format": "raw"}),
        &ctx,
    )
    .await
    .unwrap();
    assert_eq!(super::support::text(&raw), "one\ntwo\nthree\n");
    // The same request twice returns the content again: no cache placeholder.
    let again = call("read", json!({"file_path": "src/nested/a.txt"}), &ctx)
        .await
        .unwrap();
    assert!(super::support::text(&again).contains("three"));

    let range = call(
        "read",
        json!({"file_path": "./src/nested/a.txt", "offset": 2, "limit": 1}),
        &ctx,
    )
    .await
    .unwrap();
    let range = super::support::text(&range);
    assert!(
        range.contains("Showing lines 2-2 of 3") && !range.contains("three"),
        "{range}"
    );

    for (file, expected, encoding) in [
        ("bom.txt", "bom text", "auto"),
        ("utf16.txt", "hi", "auto"),
        ("gbk.txt", "中文", "gbk"),
    ] {
        let output = call(
            "read",
            json!({"file_path": file, "format": "raw", "encoding": encoding}),
            &ctx,
        )
        .await
        .unwrap();
        assert!(super::support::text(&output).contains(expected), "{file}");
    }
    let binary = call("read", json!({"file_path": "gbk.txt"}), &ctx).await;
    assert!(matches!(binary, Err(ToolError::Execution(message)) if message.contains("encoding")));
    let empty = call("read", json!({"file_path": "empty.txt"}), &ctx)
        .await
        .unwrap();
    assert!(super::support::text(&empty).contains("contents are empty"));

    let selector = call(
        "read",
        json!({"file_path": "src/nested/a.txt", "format": "raw", "offset": 1}),
        &ctx,
    )
    .await;
    assert!(matches!(selector, Err(ToolError::InvalidInput(_))));
    let pages = call(
        "read",
        json!({"file_path": "src/nested/a.txt", "pages": "1"}),
        &ctx,
    )
    .await;
    assert!(matches!(pages, Err(ToolError::InvalidInput(_))));
    let root = call("read", json!({"file_path": "."}), &ctx).await;
    assert!(matches!(root, Err(ToolError::InvalidInput(_))));
    assert_eq!(
        fixture.tree(),
        before,
        "strict reads create and chmod nothing"
    );
}

#[tokio::test]
async fn notebooks_images_and_output_limits_stay_bounded() {
    let fixture = Fixture::new();
    fixture.write(
        "nb.ipynb",
        r#"{"cells":[{"cell_type":"code","source":["print(1)"],"outputs":[{"text":"1"}]}]}"#,
    );
    fixture.write("pic.png", png(40, 40));
    fixture.write("wide.png", png(8200, 1));
    fixture.write("fake.png", b"not an image");
    fixture.write("long.txt", "x".repeat(10_000));
    let ctx = fixture.strict(&[]).with_output_limits(2_000, 1_000, 500);
    let before = fixture.tree();

    let notebook = call("read", json!({"file_path": "nb.ipynb"}), &ctx)
        .await
        .unwrap();
    assert!(text(&notebook).contains("Cell 1 [code]") && text(&notebook).contains("print(1)"));
    let image = call("read", json!({"file_path": "pic.png"}), &ctx)
        .await
        .unwrap();
    assert!(!image.is_error);
    assert!(
        image
            .content
            .iter()
            .any(|block| matches!(block, kcoder_types::ContentBlock::Image { .. }))
    );
    assert!(text(&image).contains("40x40"));
    let wide = call("read", json!({"file_path": "wide.png"}), &ctx)
        .await
        .unwrap();
    assert!(
        wide.is_error && text(&wide).contains("too large"),
        "{}",
        text(&wide)
    );
    let fake = call("read", json!({"file_path": "fake.png"}), &ctx)
        .await
        .unwrap();
    assert!(fake.is_error);
    let raw_image = call(
        "read",
        json!({"file_path": "pic.png", "format": "raw"}),
        &ctx,
    )
    .await;
    assert!(matches!(raw_image, Err(ToolError::InvalidInput(_))));

    let long = call("read", json!({"file_path": "long.txt"}), &ctx)
        .await
        .unwrap();
    assert!(
        text(&long).len() < 2_600,
        "numbered output is truncated without a spill"
    );
    let raw_long = call(
        "read",
        json!({"file_path": "long.txt", "format": "raw"}),
        &ctx,
    )
    .await;
    assert!(
        matches!(raw_long, Err(ToolError::Execution(message)) if message.contains("output budget"))
    );
    assert_eq!(fixture.tree(), before, "no spill or cache file was written");
}

#[tokio::test]
async fn byte_ceilings_are_explicit() {
    let fixture = Fixture::new();
    let large = vec![b'a'; 16 * 1024 * 1024 + 1];
    fixture.write("large.txt", &large);
    let mut image = png(40, 40);
    image.resize(10 * 1024 * 1024 + 1, 0);
    fixture.write("large.png", image);
    let ctx = fixture.strict(&[]);
    let text_output = call("read", json!({"file_path": "large.txt"}), &ctx)
        .await
        .unwrap();
    assert!(
        text_output.is_error
            && text(&text_output).contains("16777216 byte group workspace read limit")
    );
    let image_output = call("read", json!({"file_path": "large.png"}), &ctx)
        .await
        .unwrap();
    assert!(image_output.is_error && text(&image_output).contains("larger than 10 MB"));
}

#[tokio::test]
async fn strict_pdf_is_refused_without_reading_while_ordinary_pdf_is_unchanged() {
    let fixture = Fixture::new();
    fixture.write("doc.pdf", b"%PDF-1.4 not parsed");
    let strict = call(
        "read",
        json!({"file_path": "doc.pdf"}),
        &fixture.strict(&[]),
    )
    .await
    .unwrap();
    assert!(strict.is_error);
    assert!(text(&strict).contains("confined parser worker"));
    assert!(
        !text(&strict).contains("not parsed"),
        "PDF bytes are never shown as text"
    );
    assert!(crate::file_read!(strict).is_none());
    let selector = call(
        "read",
        json!({"file_path": "doc.pdf", "offset": 1}),
        &fixture.strict(&[]),
    )
    .await;
    assert!(matches!(selector, Err(ToolError::InvalidInput(_))));
    // The ordinary path still dispatches to the PDF reader (its result depends on the
    // host's pdftotext and is not asserted beyond "not the strict refusal").
    let ordinary = call("read", json!({"file_path": "doc.pdf"}), &fixture.ordinary()).await;
    if let Ok(output) = &ordinary {
        assert!(!text(output).contains("confined parser worker"));
    }
}

#[tokio::test]
async fn evidence_is_bound_to_the_capability_and_revoked_by_replacement_or_policy_change() {
    let fixture = Fixture::new();
    let path = fixture.write("real/data.txt", "complete body\n");
    let ctx = fixture.strict(&["blocked"]);
    let output = call("read", json!({"file_path": "real/data.txt"}), &ctx)
        .await
        .unwrap();
    let evidence = crate::file_read!(output).expect("strict read evidence");
    assert_eq!(evidence.path(), path);
    assert!(evidence.still_matches());
    let (bytes, sha) = evidence.full_content_observation().unwrap();
    assert_eq!(bytes, 14);
    use sha2::Digest;
    assert_eq!(
        sha,
        format!("{:x}", sha2::Sha256::digest(b"complete body\n"))
    );
    assert!(evidence.unpublished_cache_binding().is_none());

    // Atomic replacement with identical bytes still revokes the evidence.
    let staged = fixture.write("real/staged.txt", "complete body\n");
    std::fs::rename(&staged, &path).unwrap();
    assert!(!evidence.still_matches());
    assert!(evidence.full_content_observation().is_none());

    // A fresh read is valid until a denied rule becomes unverifiable.
    let output = call("read", json!({"file_path": "real/data.txt"}), &ctx)
        .await
        .unwrap();
    let evidence = crate::file_read!(output).unwrap().clone();
    assert!(evidence.still_matches());
    std::os::unix::fs::symlink("real", fixture.root.join("blocked")).unwrap();
    assert!(
        !evidence.still_matches(),
        "current deny check, not the earlier verdict"
    );
    std::fs::remove_file(fixture.root.join("blocked")).unwrap();

    // A hard link created after the read also revokes it.
    let output = call("read", json!({"file_path": "real/data.txt"}), &ctx)
        .await
        .unwrap();
    let evidence = crate::file_read!(output).unwrap().clone();
    std::fs::hard_link(&path, fixture.root.join("alias.txt")).unwrap();
    assert!(!evidence.still_matches());
}

#[tokio::test]
async fn evidence_is_revoked_when_the_root_is_replaced() {
    let fixture = Fixture::new();
    fixture.write("data.txt", "body");
    let ctx = fixture.strict(&[]);
    let output = call("read", json!({"file_path": "data.txt"}), &ctx)
        .await
        .unwrap();
    let evidence = crate::file_read!(output).unwrap().clone();
    std::fs::rename(&fixture.root, fixture.base.join("old-ws")).unwrap();
    std::fs::create_dir(&fixture.root).unwrap();
    std::fs::rename(
        fixture.base.join("old-ws/data.txt"),
        fixture.root.join("data.txt"),
    )
    .unwrap();
    assert!(!evidence.still_matches());
    let changed = call("read", json!({"file_path": "data.txt"}), &ctx)
        .await
        .unwrap();
    assert!(changed.is_error && text(&changed).contains("root changed"));
}

#[tokio::test]
async fn evidence_uses_complete_lines_and_refuses_oversized_or_private_sources() {
    use kcoder_tools::group_chat::verify_workspace_evidence;
    use kcoder_types::group_chat::{EvidenceFailureReason as Failure, UnverifiedEvidenceRef};
    use std::time::Duration;

    let fixture = Fixture::new();
    fixture.write("src/many.txt", "x\n".repeat(41));
    fixture.write("src/wide.txt", "x".repeat(8 * 1024 + 1));
    fixture.write("src/large.txt", "x".repeat(1024 * 1024 + 1));
    fixture.write("src/.env", "opaque-private-fixture");
    fixture.write("src/small.txt", "alpha\nbeta");
    let ctx = fixture.strict(&[]);
    let read = |path: &str, start_line, end_line| {
        verify_workspace_evidence(
            &ctx,
            UnverifiedEvidenceRef {
                path: path.to_owned(),
                start_line,
                end_line,
            },
            Duration::from_secs(5),
        )
    };
    let quoted = read("src/small.txt", 2, 2).await.unwrap();
    assert_eq!(quoted.excerpt(), "beta");
    assert_eq!(
        read("src/many.txt", 1, 41).await.unwrap_err(),
        Failure::TooLong
    );
    assert_eq!(
        read("src/wide.txt", 1, 1).await.unwrap_err(),
        Failure::TooLong
    );
    assert_eq!(
        read("src/large.txt", 1, 1).await.unwrap_err(),
        Failure::TooLong
    );
    assert_eq!(
        read("src/.env", 1, 1).await.unwrap_err(),
        Failure::ReadDenied
    );
    assert_eq!(
        read("src/missing.txt", 1, 1).await.unwrap_err(),
        Failure::NotFound
    );
}
