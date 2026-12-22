//! Strict calls launch no ripgrep or PDF process. The parent re-runs this same test
//! binary with fake `rg`/`pdftotext` executables that record every launch; the
//! ordinary grep in the child is the positive control proving the fakes are reachable.
use super::support::*;
use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

const CHILD: &str = "KCODER_GROUP_WORKSPACE_TOOLS_CHILD";
const MARKERS: &str = "KCODER_GROUP_WORKSPACE_TOOLS_MARKERS";

/// The marker path is written into the script because tool processes run with an
/// isolated environment.
fn fake(bin: &Path, markers: &Path, name: &str) {
    let path = bin.join(name);
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\necho ran > '{}/{name}.ran'\nexit 1\n",
            markers.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn launched(markers: &Path) -> Vec<String> {
    let mut names = std::fs::read_dir(markers)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    names.sort();
    names
}

#[test]
fn strict_tools_launch_no_search_or_pdf_process() {
    if std::env::var_os(CHILD).is_some() {
        return;
    }
    let tools = tempfile::tempdir().unwrap();
    let bin = tools.path().join("bin");
    let markers = tools.path().join("markers");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(&markers).unwrap();
    fake(&bin, &markers, "rg");
    fake(&bin, &markers, "pdftotext");
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "subprocess::child_runs_tools",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(CHILD, "1")
        .env(MARKERS, &markers)
        .env("KCODER_RIPGREP_PATH", bin.join("rg"))
        .env("PATH", path)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "child failed: {stdout}{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.contains("STRICT-NO-PROCESS-OK"), "{stdout}");
    assert!(stdout.contains("ORDINARY-RG-REACHED-OK"), "{stdout}");
}

#[test]
fn child_runs_tools() {
    let Some(markers) = std::env::var_os(MARKERS) else {
        return;
    };
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    let markers = std::path::PathBuf::from(markers);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let fixture = Fixture::new();
        fixture.write("src/a.rs", "needle\n");
        fixture.write("doc.pdf", b"%PDF-1.4");
        let ctx = fixture.strict(&[]);
        for (tool, input) in [
            ("grep", json!({"pattern": "needle"})),
            ("grep", json!({"pattern": "needle", "output_mode": "count"})),
            (
                "grep",
                json!({"pattern": "needle", "output_mode": "content", "path": "src/a.rs"}),
            ),
            ("glob", json!({"pattern": "**/*.rs"})),
            ("glob", json!({"pattern": "**/*", "output_mode": "count"})),
            ("read", json!({"file_path": "doc.pdf"})),
            ("read", json!({"file_path": "doc.pdf", "pages": "1"})),
        ] {
            let result = call(tool, input, &ctx).await;
            assert!(result.is_ok(), "{tool}: {result:?}");
        }
        assert!(launched(&markers).is_empty(), "{:?}", launched(&markers));
        println!("STRICT-NO-PROCESS-OK");
        let _ = call("grep", json!({"pattern": "needle"}), &fixture.ordinary()).await;
        assert!(launched(&markers).contains(&"rg.ran".to_string()));
        println!("ORDINARY-RG-REACHED-OK");
    });
}
