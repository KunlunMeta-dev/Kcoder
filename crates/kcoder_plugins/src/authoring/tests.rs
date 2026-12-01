use std::{fs, io::Read, path::Path};

use serde_json::{Value, json};
use tempfile::tempdir;

use super::*;
use crate::{PluginSource, load_marketplace_manifest};

#[test]
fn scaffold_checks_as_a_plugin_and_does_not_replace_existing_files() {
    let work = tempdir().unwrap();
    let sdk = work.path().join("sdk");
    fs::create_dir(&sdk).unwrap();
    fs::write(sdk.join("Cargo.toml"), "").unwrap();
    let project = work.path().join("plugin-project");
    new_project(&project, "example-echo", &sdk).unwrap();
    let cargo = fs::read_to_string(project.join("Cargo.toml")).unwrap();
    assert!(cargo.contains("name = \"example-echo\""));
    assert!(cargo.contains("kcoder_plugin_sdk"));
    assert_eq!(
        check_plugin(&project.join("plugin")).unwrap().mcp_servers,
        1
    );

    fs::write(project.join("src/main.rs"), "existing source").unwrap();
    assert!(new_project(&project, "example-echo", &sdk).is_err());
    assert_eq!(
        fs::read_to_string(project.join("src/main.rs")).unwrap(),
        "existing source"
    );
    fs::write(project.join("plugin/mcp.json"), "{}").unwrap();
    assert!(check_plugin(&project.join("plugin")).is_err());
}

#[test]
fn archive_contains_relocatable_executable_and_preserves_existing_output() {
    let work = tempdir().unwrap();
    let sdk = work.path().join("sdk");
    fs::create_dir(&sdk).unwrap();
    fs::write(sdk.join("Cargo.toml"), "").unwrap();
    let project = work.path().join("project");
    new_project(&project, "example-echo", &sdk).unwrap();
    let before = fs::read(project.join("plugin/mcp.json")).unwrap();
    let binary = work.path().join("fixture-elf");
    let mut bytes = [0; 64];
    bytes[..7].copy_from_slice(b"\x7fELF\x02\x01\x01");
    bytes[16] = 2;
    bytes[18] = 62;
    bytes[24] = 1;
    fs::write(&binary, bytes).unwrap();
    let output = work.path().join("package.zip");
    assert!(
        pack(
            &project.join("plugin"),
            &binary,
            Platform::WindowsX64,
            &output
        )
        .is_err()
    );
    assert!(!output.exists());
    let receipt = pack(
        &project.join("plugin"),
        &binary,
        Platform::LinuxX64,
        &output,
    )
    .unwrap();
    let archive_bytes = fs::read(&output).unwrap();
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(&archive_bytes)).unwrap();
    assert_eq!(
        archive
            .by_name("bin/kcoder-plugin-tool")
            .unwrap()
            .unix_mode()
            .unwrap()
            & 0o777,
        0o755
    );
    let mut config = String::new();
    archive
        .by_name("mcp.json")
        .unwrap()
        .read_to_string(&mut config)
        .unwrap();
    let config: Value = serde_json::from_str(&config).unwrap();
    assert_eq!(
        config["mcpServers"]["tools"]["command"],
        "./bin/kcoder-plugin-tool"
    );
    assert_eq!(receipt.sha256.len(), 64);
    assert_eq!(fs::read(project.join("plugin/mcp.json")).unwrap(), before);
    assert!(
        pack(
            &project.join("plugin"),
            &binary,
            Platform::LinuxX64,
            &output
        )
        .is_err()
    );
    assert_eq!(fs::read(output).unwrap(), archive_bytes);
}

fn write_registry(path: &Path, releases: Vec<Value>) {
    let registry = json!({ "schemaVersion": 1, "plugins": [{
        "name": "example-echo",
        "description": "Return text using a Rust tool.",
        "repository": "https://example.invalid/community/echo.git",
        "releases": releases,
    }] });
    project::write_json(path, &registry).unwrap();
}

#[test]
fn catalog_pins_platform_release_and_rejects_rewriting_history() {
    let root = tempdir().unwrap();
    let previous = root.path().join("previous.json");
    let candidate = root.path().join("candidate.json");
    let first_commit = "1234567890123456789012345678901234567890";
    let first = json!({ "version": "1.0.0", "commit": first_commit,
        "platforms": ["linux-x64", "windows-x64"] });
    let second = json!({ "version": "1.1.0", "commit": "abcdefabcdefabcdefabcdefabcdefabcdefabcd",
        "platforms": ["linux-x64"] });
    write_registry(&previous, vec![first.clone()]);
    write_registry(&candidate, vec![first.clone(), second.clone()]);
    assert_eq!(check_catalog(&candidate, Some(&previous)).unwrap(), 1);

    let folder = root.path().join("windows");
    let marketplace = export_catalog(&candidate, Platform::WindowsX64, &folder).unwrap();
    let market = load_marketplace_manifest(&marketplace).unwrap();
    let entry = &market.plugins[0];
    assert_eq!(entry.version.as_deref(), Some("1.0.0"));
    assert!(
        matches!(&entry.source, PluginSource::Git { path: Some(path), sha: Some(sha), .. }
        if path == "releases/1.0.0/windows-x64" && sha == first_commit)
    );

    let mut changed = first;
    changed["commit"] = second["commit"].clone();
    write_registry(&candidate, vec![changed, second]);
    assert!(
        check_catalog(&candidate, Some(&previous))
            .unwrap_err()
            .to_string()
            .contains("published releases changed")
    );
}
