use std::{fs, path::Path};

use anyhow::{Context, Result, ensure};
use serde_json::json;

use crate::PluginId;

const MAIN_TEMPLATE: &str = include_str!("template.rs");

/// Create a new Cargo project and its Agent Plugins manifests in a new directory.
pub fn new_project(destination: &Path, name: &str, sdk_path: &Path) -> Result<()> {
    PluginId::new(name, "local")?;
    ensure!(
        name.as_bytes().first().is_some_and(u8::is_ascii_lowercase) && !name.contains('.'),
        "Rust plugin names must start with a lowercase letter and use letters, digits and dashes"
    );
    let sdk_path = dunce::canonicalize(sdk_path).context("could not find the Rust plugin SDK")?;
    ensure!(
        sdk_path.join("Cargo.toml").is_file(),
        "SDK path must contain Cargo.toml"
    );
    let sdk_path = sdk_path.to_str().context("SDK path must be UTF-8")?;
    let cargo = format!(
        r#"[package]
name = "{name}"
version = "0.1.0"
edition = "2024"
rust-version = "1.95"

[dependencies]
kcoder_plugin_sdk = {{ path = {} }}
anyhow = "1"
schemars = "1"
serde = {{ version = "1", features = ["derive"] }}
tokio = {{ version = "1", features = ["macros", "rt"] }}

[[bin]]
name = "kcoder-plugin-tool"
path = "src/main.rs"

[workspace]
"#,
        serde_json::to_string(sdk_path)?
    );

    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let staging = tempfile::tempdir_in(parent)?;
    fs::create_dir(staging.path().join("src"))?;
    fs::create_dir(staging.path().join("plugin"))?;
    fs::write(staging.path().join("src/main.rs"), MAIN_TEMPLATE)?;
    fs::write(staging.path().join("Cargo.toml"), cargo)?;
    fs::write(staging.path().join(".gitignore"), "/target/\n/dist/\n")?;
    write_json(
        &staging.path().join("plugin/plugin.json"),
        &json!({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            "name": name,
            "version": "0.1.0",
            "description": "A Rust tool plugin for KCoder."
        }),
    )?;
    write_json(
        &staging.path().join("plugin/mcp.json"),
        &json!({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            "mcpServers": { "tools": { "type": "stdio", "command": "kcoder-plugin-tool" } }
        }),
    )?;
    match fs::symlink_metadata(destination) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
        Ok(_) => anyhow::bail!("plugin project destination already exists"),
    }
    fs::rename(staging.path(), destination).context("could not publish the plugin project")
}

pub(super) fn write_json(path: &Path, value: &serde_json::Value) -> Result<()> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    fs::write(path, bytes)?;
    Ok(())
}
