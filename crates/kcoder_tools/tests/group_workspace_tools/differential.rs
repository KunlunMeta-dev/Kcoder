//! Strict grep against the actual ordinary builtin, which runs the installed ripgrep,
//! on identical owned fixtures. Without ripgrep the ordinary builtin uses its regex
//! fallback, so the comparison is skipped and the missing prerequisite is printed.
use super::support::*;
use serde_json::{Value, json};

fn ripgrep_available() -> bool {
    let found = ["KCODER_RIPGREP_PATH", "KCODER_RG_PATH"]
        .iter()
        .any(|name| std::env::var_os(name).is_some())
        || which::which("rg").is_ok();
    if !found {
        eprintln!("PREREQUISITE MISSING: ripgrep not found; strict/ripgrep differential skipped");
    }
    found
}

async fn both(fixture: &Fixture, input: Value) -> (String, String) {
    let strict = call("grep", input.clone(), &fixture.strict(&[]))
        .await
        .unwrap();
    let ordinary = call("grep", input, &fixture.ordinary()).await.unwrap();
    (text(&strict), text(&ordinary))
}

#[tokio::test]
async fn counts_and_content_agree_with_actual_ripgrep() {
    if !ripgrep_available() {
        return;
    }
    let cases: &[(&[u8], &str, bool)] = &[
        (b"xxx\n", "x", false),
        (b"xxx\n", "x", true),
        (b"x\nx\n", "^", true),
        (b"x\nx\n", "$", true),
        (b"a\nb\na\nb\n", "a\\nb", true),
        (b"", "^", true),
        (b"x\nx\n", "x.*x", true),
        (b"xxx\na\nb\n", "x|a\\nb", true),
        (b"xxxx\n", "x|a\\nb", true),
        (b"a\nb\na\nb\n", "a\\nb|b", true),
        (b"a\nb\na\nb\n", "a\\nb|a", true),
        (b"xx\nxx\n", "x\\nx|x", true),
        (b"x\nx\n", "x*", true),
        (b"x\nx\n", "^|x\\nx", true),
        (b"ab\nab\n", "[^z]b", true),
        (b"a b\nc\n", "\\s", true),
        (b"\xff\n", "\u{FFFD}", false),
        ("\u{FFFD}\n".as_bytes(), "\u{FFFD}", false),
        (b"\xffab\n", "ab", false),
        (b"a\xffb\n", "a.b", false),
    ];
    for (index, (bytes, pattern, multiline)) in cases.iter().enumerate() {
        let fixture = Fixture::new();
        let name = format!("case{index}.txt");
        fixture.write(&name, bytes);
        for mode in ["count", "files_with_matches", "content"] {
            let input = json!({
                "pattern": pattern,
                "path": name,
                "multiline": multiline,
                "output_mode": mode,
            });
            let (strict, ordinary) = both(&fixture, input).await;
            assert_eq!(strict, ordinary, "case {index} {pattern:?} {mode}");
        }
    }
}

#[tokio::test]
async fn context_rendering_agrees_with_actual_ripgrep() {
    if !ripgrep_available() {
        return;
    }
    let fixture = Fixture::new();
    let body = (1..=30)
        .map(|line| {
            if line % 7 == 0 {
                format!("hit {line}")
            } else {
                format!("line {line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    fixture.write("ctx.txt", format!("{body}\n"));
    for (before, after) in [(0, 0), (1, 1), (2, 0), (0, 3), (5, 5)] {
        let input = json!({
            "pattern": "hit",
            "path": "ctx.txt",
            "output_mode": "content",
            "-B": before,
            "-A": after,
        });
        let (strict, ordinary) = both(&fixture, input).await;
        assert_eq!(strict, ordinary, "-B {before} -A {after}");
    }
    let input = json!({"pattern": "hit 7\\nline 8", "path": "ctx.txt", "output_mode": "content", "multiline": true, "context": 1});
    let (strict, ordinary) = both(&fixture, input).await;
    assert_eq!(strict, ordinary);
}
