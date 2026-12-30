//! Resolve Computer Use only from the installed executable's resources tree.
//! Release metadata is trusted under the installation directory's ACL; this is
//! integrity checking, not a claim of signature verification against local admin.
use crate::runtime::{MAX_RUNTIME_HASH_WORKERS, VerifiedRuntime};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseManifest {
    schema_version: u32,
    platform: String,
    kind: String,
    resources: Vec<Resource>,
}
#[derive(Deserialize)]
struct Resource {
    path: String,
    sha256: String,
    bytes: u64,
}

/// Fast eligibility check for the consent dialog, not an integrity verdict.
/// Full hashing remains mandatory in `installed_runtime` before worker startup.
pub fn inspect_installed_layout(executable: &Path) -> Result<()> {
    ensure!(
        executable.is_absolute(),
        "absolute executable path required"
    );
    let binary_dir = executable.parent().context("missing binary directory")?;
    ensure!(
        binary_dir.file_name().is_some_and(|name| name == "bin"),
        "invalid packaged layout"
    );
    let resources = binary_dir.parent().context("missing resources directory")?;
    for relative in [
        "kcoder-release-manifest.json",
        "computer-use/files.sha256.json",
        "computer-use/runtime-manifest.json",
        "computer-use/launch.py",
    ] {
        let metadata = fs::symlink_metadata(resources.join(relative))?;
        ensure!(
            metadata.is_file()
                && !metadata.file_type().is_symlink()
                && metadata.len() > 0
                && metadata.len() <= 8 * 1024 * 1024,
            "invalid component metadata"
        );
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                metadata.file_attributes() & 0x400 == 0,
                "component metadata reparse point rejected"
            );
        }
    }
    Ok(())
}

pub fn installed_runtime(executable: &Path) -> Result<VerifiedRuntime> {
    ensure!(
        executable.is_absolute(),
        "absolute executable path required"
    );
    let binary_dir = executable.parent().context("missing binary directory")?;
    ensure!(
        binary_dir.file_name().is_some_and(|name| name == "bin"),
        "Computer Use requires the packaged resources/bin layout"
    );
    let resources = binary_dir.parent().context("missing resources directory")?;
    let manifest = resources.join("kcoder-release-manifest.json");
    let metadata = fs::symlink_metadata(&manifest)?;
    ensure!(
        metadata.is_file()
            && !metadata.file_type().is_symlink()
            && metadata.len() <= 8 * 1024 * 1024,
        "invalid release manifest file"
    );
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            metadata.file_attributes() & 0x400 == 0,
            "release manifest reparse point rejected"
        );
    }
    let mut bytes = Vec::new();
    fs::File::open(&manifest)?
        .take(8 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 8 * 1024 * 1024, "release manifest too large");
    let release: ReleaseManifest = serde_json::from_slice(&bytes)?;
    ensure!(
        release.schema_version == 1
            && release.platform == "win32"
            && release.kind == "studio-desktop",
        "unexpected desktop release identity"
    );
    let matching: Vec<_> = release
        .resources
        .iter()
        .filter(|entry| entry.path == "computer-use/files.sha256.json")
        .collect();
    ensure!(
        matching.len() == 1,
        "release must pin exactly one Computer Use inventory"
    );
    let entry = matching[0];
    ensure!(
        entry.bytes <= 8 * 1024 * 1024
            && entry.sha256.len() == 64
            && entry.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "invalid runtime inventory pin"
    );
    let root = resources.join("computer-use");
    ensure!(
        fs::symlink_metadata(root.join("files.sha256.json"))?.len() == entry.bytes,
        "inventory length differs from release"
    );
    // Also bind this runtime to the actual executable covered by the release.
    let executable_name = executable
        .file_name()
        .and_then(|name| name.to_str())
        .context("invalid executable name")?;
    // The executable pair and the Python tree are independent inputs to the
    // same cold-load decision. Reserve one of the existing hash workers for
    // the executable pair so neither check serializes the other or increases
    // the number of concurrent file reads.
    std::thread::scope(|scope| {
        let binaries =
            scope.spawn(|| verify_release_binaries(binary_dir, executable_name, &release));
        let runtime = VerifiedRuntime::verify_with_worker_limit(
            &root,
            &entry.sha256,
            MAX_RUNTIME_HASH_WORKERS - 1,
        );
        binaries
            .join()
            .map_err(|_| anyhow::anyhow!("release binary verification worker failed"))??;
        runtime
    })
}

fn verify_release_binaries(
    binary_dir: &Path,
    executable_name: &str,
    release: &ReleaseManifest,
) -> Result<()> {
    for (name, label) in [
        (executable_name, "CLI"),
        ("kcoder-process-supervisor.exe", "recovery carrier"),
    ] {
        let path = format!("bin/{name}");
        let binaries: Vec<_> = release
            .resources
            .iter()
            .filter(|item| item.path == path)
            .collect();
        ensure!(binaries.len() == 1, "release has no unique {label} entry");
        let mut file = fs::File::open(binary_dir.join(name))?;
        let mut hash = Sha256::new();
        let mut count = 0u64;
        let mut buffer = [0; 65536];
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            count += n as u64;
            ensure!(
                count <= 512 * 1024 * 1024,
                "{label} exceeds binary size limit"
            );
            hash.update(&buffer[..n]);
        }
        ensure!(
            count == binaries[0].bytes && format!("{:x}", hash.finalize()) == binaries[0].sha256,
            "{label} does not match release manifest"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    #[ignore = "requires a packaged Windows Studio installation; never activates the desktop"]
    fn installed_worker_verification_timing() {
        use std::io::{BufRead, BufReader};
        use std::time::{Duration, Instant};
        let path = std::env::var_os("KCODER_TEST_PACKAGED_EXE").unwrap();
        let start = Instant::now();
        let runtime = installed_runtime(Path::new(&path)).unwrap();
        assert!(runtime.prewarm_inventory().is_some());
        println!("full_verification_ms={}", start.elapsed().as_millis());
        let temp = tempfile::tempdir().unwrap();
        let mut command = crate::launch::worker_command(&runtime, temp.path()).unwrap();
        command.arg("--kcoder-mcp-prewarm-v1");
        let started = Instant::now();
        let mut child = crate::windows_process::JobChild::spawn_preloaded(&command).unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let log = std::thread::spawn(move || std::io::copy(&mut stderr, &mut std::io::sink()));
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut line = String::new();
            let _ = BufReader::new(stdout).read_line(&mut line);
            let _ = tx.send(line);
        });
        let marker = rx.recv_timeout(Duration::from_secs(100));
        let elapsed = started.elapsed();
        child.terminate_and_wait(Duration::from_secs(5)).unwrap();
        reader.join().unwrap();
        let _ = log.join().unwrap();
        assert_eq!(marker.unwrap().trim(), "KCODER_MCP_READY_V1");
        println!("prewarm_ms={}", elapsed.as_millis());
    }

    #[test]
    fn eligibility_does_not_claim_integrity_or_hash_runtime_contents() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(temp.path().join("computer-use")).unwrap();
        let executable = bin.join("kcoder.exe");
        assert!(inspect_installed_layout(&executable).is_err());
        for relative in [
            "kcoder-release-manifest.json",
            "computer-use/files.sha256.json",
            "computer-use/runtime-manifest.json",
            "computer-use/launch.py",
        ] {
            std::fs::write(temp.path().join(relative), b"invalid-but-present").unwrap();
        }
        assert!(inspect_installed_layout(&executable).is_ok());
        assert!(installed_runtime(&executable).is_err());
        std::fs::remove_file(temp.path().join("computer-use/launch.py")).unwrap();
        assert!(inspect_installed_layout(&executable).is_err());
    }

    #[test]
    fn packaged_binaries_and_runtime_tree_must_all_match_release() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("bin");
        let root = temp.path().join("computer-use");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(root.join("runtime/python")).unwrap();
        let executable = bin.join("kcoder.exe");
        fs::write(&executable, b"cli").unwrap();
        let carrier = bin.join("kcoder-process-supervisor.exe");
        fs::write(&carrier, b"carrier").unwrap();
        let manifest =
            br#"{"schemaVersion":1,"python":"runtime/python/python.exe","pythonVersion":"3.14.6","inputTrackingVersion":1,"clipboardRecoveryVersion":1,"clearTextVersion":1}"#;
        let resources: [(&str, &[u8]); 7] = [
            ("runtime/python/python.exe", b"python"),
            ("launch.py", b"launch"),
            ("worker.toml", b"config"),
            ("runtime-manifest.json", manifest),
            ("source/src/windows_mcp/kcoder_clipboard.py", b"wrapper"),
            ("source/src/windows_mcp/kcoder_clipboard_guard.py", b"guard"),
            ("source/src/windows_mcp/kcoder_clear.py", b"clear"),
        ];
        let mut files = serde_json::Map::new();
        for (path, data) in resources {
            fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
            fs::write(root.join(path), data).unwrap();
            files.insert(path.into(),serde_json::json!({"sha256":format!("{:x}",Sha256::digest(data)),"bytes":data.len()}));
        }
        let inventory =
            serde_json::to_vec(&serde_json::json!({"schemaVersion":1,"files":files})).unwrap();
        fs::write(root.join("files.sha256.json"), &inventory).unwrap();
        let release = serde_json::json!({"schemaVersion":1,"kind":"studio-desktop","platform":"win32","resources":[
            {"path":"computer-use/files.sha256.json","sha256":format!("{:x}",Sha256::digest(&inventory)),"bytes":inventory.len()},
            {"path":"bin/kcoder.exe","sha256":format!("{:x}",Sha256::digest(b"cli")),"bytes":3},
            {"path":"bin/kcoder-process-supervisor.exe","sha256":format!("{:x}",Sha256::digest(b"carrier")),"bytes":7}
        ]});
        fs::write(
            temp.path().join("kcoder-release-manifest.json"),
            serde_json::to_vec(&release).unwrap(),
        )
        .unwrap();
        assert!(installed_runtime(&executable).is_ok());
        fs::write(&carrier, b"changed").unwrap();
        assert!(
            installed_runtime(&executable)
                .unwrap_err()
                .to_string()
                .contains("recovery carrier does not match")
        );
        fs::write(&carrier, b"carrier").unwrap();
        let launcher = root.join("launch.py");
        fs::write(&launcher, b"edits!").unwrap();
        assert!(
            installed_runtime(&executable)
                .unwrap_err()
                .to_string()
                .contains("runtime resource hash mismatch: launch.py")
        );
        fs::write(launcher, b"launch").unwrap();
        fs::write(&executable, b"bad").unwrap();
        assert!(
            installed_runtime(&executable)
                .unwrap_err()
                .to_string()
                .contains("CLI does not match")
        );
    }

    #[test]
    fn rejects_development_layout_and_missing_pins() {
        let temp = tempfile::tempdir().unwrap();
        assert!(installed_runtime(&temp.path().join("kcoder.exe")).is_err());
        let bin = temp.path().join("bin");
        fs::create_dir(&bin).unwrap();
        fs::write(bin.join("kcoder.exe"), b"binary").unwrap();
        fs::write(
            temp.path().join("kcoder-release-manifest.json"),
            br#"{"schemaVersion":1,"kind":"studio-desktop","platform":"win32","resources":[]}"#,
        )
        .unwrap();
        assert!(
            installed_runtime(&bin.join("kcoder.exe"))
                .unwrap_err()
                .to_string()
                .contains("exactly one")
        );
    }
}
