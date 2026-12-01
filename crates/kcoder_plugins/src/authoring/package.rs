use std::{
    fs::{self, File},
    io::{self, Read, Seek},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use semver::Version;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use walkdir::WalkDir;
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use super::{Platform, project::write_json};
use crate::{
    CompatibilityIssue, InstallLimits, PluginCancellationToken, PluginId, PluginManifestFormat,
    load_plugin_manifest,
};

#[derive(Debug, Serialize)]
pub struct CheckedPlugin {
    pub name: String,
    pub version: Version,
    pub mcp_servers: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub compatibility_issues: Vec<CompatibilityIssue>,
}

#[derive(Debug, Serialize)]
pub struct PackageReceipt {
    pub plugin: CheckedPlugin,
    pub platform: Platform,
    pub archive: PathBuf,
    pub sha256: String,
}

/// Check a package with the same manifest and MCP preflight used by the host.
pub fn check_plugin(source: &Path) -> Result<CheckedPlugin> {
    let staging = stage(source)?;
    check_staged(staging.path())
}

fn stage(source: &Path) -> Result<tempfile::TempDir> {
    let staging = tempfile::tempdir()?;
    let root = dunce::canonicalize(staging.path())?;
    crate::store::copy_local_tree(
        source,
        &root,
        InstallLimits::default(),
        Instant::now() + Duration::from_secs(30),
        &PluginCancellationToken::default(),
    )?;
    Ok(staging)
}

fn check_staged(root: &Path) -> Result<CheckedPlugin> {
    let root = dunce::canonicalize(root)?;
    let loaded = load_plugin_manifest(&root)?.context("plugin.json is required")?;
    let manifest = loaded.manifest;
    ensure!(
        manifest.format == PluginManifestFormat::AgentPluginsV1,
        "expected an Agent Plugins 1.0.0 plugin.json"
    );
    ensure!(
        loaded.shadowed_manifest_paths.is_empty(),
        "more than one plugin manifest is present"
    );
    PluginId::new(&manifest.name, "local")?;
    let version = Version::parse(
        manifest
            .version
            .as_deref()
            .context("plugin version is required")?,
    )?;
    let mcp = crate::contributions::mcp::preflight_manifest_with_env(
        &manifest.name,
        &root,
        &manifest,
        |_| None,
    )
    .map_err(anyhow::Error::msg)?;
    ensure!(
        mcp.warnings.is_empty(),
        "invalid MCP server configuration: {}",
        mcp.warnings.join(", ")
    );
    let hooks = crate::contributions::hooks::resolve(&root, &manifest.contributions.hooks)
        .map_err(anyhow::Error::msg)?;
    ensure!(
        hooks.warnings.is_empty(),
        "invalid Hook configuration: {}",
        hooks
            .warnings
            .iter()
            .map(|warning| warning.message.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    );
    Ok(CheckedPlugin {
        name: manifest.name,
        version,
        mcp_servers: mcp.configs.len(),
        compatibility_issues: loaded.compatibility.issues,
    })
}

/// Bundle a compiled executable with its manifests and assets in a portable ZIP.
pub fn pack(
    source: &Path,
    binary: &Path,
    platform: Platform,
    output: &Path,
) -> Result<PackageReceipt> {
    let staging = stage(source)?;
    let root = staging.path();
    check_staged(root)?;
    let executable = format!("bin/{}", platform.executable());
    stage_binary(binary, &root.join(&executable), platform)?;
    set_bundled_command(root, &executable)?;
    let plugin = check_staged(root)?;

    let parent = output
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut archive = tempfile::NamedTempFile::new_in(parent)?;
    write_archive(root, &executable, archive.as_file_mut())?;
    let file = archive.as_file_mut();
    file.sync_all()?;
    file.rewind()?;
    let mut hash = Sha256::new();
    io::copy(file, &mut hash)?;
    let sha256 = format!("{:x}", hash.finalize());
    archive
        .persist_noclobber(output)
        .context("could not publish plugin archive")?;
    Ok(PackageReceipt {
        plugin,
        platform,
        archive: output.into(),
        sha256,
    })
}

fn stage_binary(binary: &Path, destination: &Path, platform: Platform) -> Result<()> {
    let metadata = fs::symlink_metadata(binary)?;
    ensure!(metadata.is_file(), "expected an ordinary build artifact");
    let max_bytes = InstallLimits::default().max_file_bytes;
    let mut bytes = Vec::new();
    File::open(binary)?
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= max_bytes,
        "tool binary exceeds {max_bytes} bytes"
    );
    ensure!(
        is_executable(&bytes, platform),
        "binary is not a {} executable",
        platform.name()
    );
    fs::create_dir_all(destination.parent().context("missing binary directory")?)?;
    let mut file = File::create_new(destination)
        .context("bundled executable already exists in the source package")?;
    io::copy(&mut bytes.as_slice(), &mut file)?;
    Ok(())
}

fn set_bundled_command(root: &Path, executable: &str) -> Result<()> {
    let path = root.join("mcp.json");
    let mut config: Value =
        serde_json::from_reader(File::open(&path).context("mcp.json is required")?)?;
    let mut stdio = config["mcpServers"]
        .as_object_mut()
        .context("mcpServers is required")?
        .values_mut()
        .filter(|server| server["type"] == "stdio");
    let server = stdio.next().context("a stdio MCP server is required")?;
    ensure!(
        stdio.next().is_none(),
        "packaging one executable requires exactly one stdio MCP server"
    );
    server["command"] = Value::String(format!("./{executable}"));
    write_json(&path, &config)
}

fn write_archive(root: &Path, executable: &str, file: &mut File) -> Result<()> {
    let mut archive = ZipWriter::new(file);
    let limits = InstallLimits::default();
    let mut bytes = 0;
    for (index, entry) in WalkDir::new(root)
        .min_depth(1)
        .sort_by_file_name()
        .into_iter()
        .enumerate()
    {
        let entry = entry?;
        ensure!(
            index < limits.max_files,
            "package has too many files and directories"
        );
        let components = entry
            .path()
            .strip_prefix(root)?
            .iter()
            .map(|part| {
                let part = part.to_str().context("package path is not UTF-8")?;
                ensure!(
                    !part.contains(['\\', ':']) && !part.chars().any(char::is_control),
                    "package path is not portable"
                );
                Ok(part)
            })
            .collect::<Result<Vec<_>>>()?;
        let name = components.join("/");
        ensure!(
            components.len() <= limits.max_depth && name.len() <= limits.max_path_bytes,
            "package path exceeds install limits"
        );
        if entry.file_type().is_dir() {
            archive.add_directory(name, SimpleFileOptions::default().unix_permissions(0o755))?;
            continue;
        }
        ensure!(
            entry.file_type().is_file(),
            "only ordinary package files can be archived"
        );
        let metadata = entry.metadata()?;
        let mode = if name == executable || source_executable(&metadata) {
            0o755
        } else {
            0o644
        };
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(mode);
        archive.start_file(name, options)?;
        let copied = io::copy(
            &mut File::open(entry.path())?.take(limits.max_file_bytes + 1),
            &mut archive,
        )?;
        bytes += copied;
        ensure!(
            copied <= limits.max_file_bytes && bytes <= limits.max_total_bytes,
            "package exceeds install size limits"
        );
    }
    archive.finish()?;
    Ok(())
}

fn source_executable(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        false
    }
}

fn is_executable(bytes: &[u8], platform: Platform) -> bool {
    match platform {
        Platform::LinuxX64 => {
            bytes.get(..7) == Some(b"\x7fELF\x02\x01\x01")
                && bytes.len() >= 64
                && matches!(bytes[16..18], [2 | 3, 0])
                && bytes[18..20] == [62, 0]
                && bytes[24..32].iter().any(|byte| *byte != 0)
        }
        Platform::WindowsX64 => windows_executable(bytes),
        Platform::MacosArm64 => {
            bytes.len() >= 32
                && bytes[..4] == [0xcf, 0xfa, 0xed, 0xfe]
                && bytes[4..8] == [0x0c, 0, 0, 1]
                && bytes[12..16] == [2, 0, 0, 0]
        }
    }
}

fn windows_executable(bytes: &[u8]) -> bool {
    if bytes.len() < 64 || !bytes.starts_with(b"MZ") {
        return false;
    }
    let offset = u32::from_le_bytes(bytes[60..64].try_into().expect("checked DOS header")) as usize;
    if offset < 64 || offset > bytes.len().saturating_sub(26) {
        return false;
    }
    let header = &bytes[offset..offset + 26];
    let flags = u16::from_le_bytes([header[22], header[23]]);
    header[..6] == *b"PE\0\0\x64\x86"
        && header[24..26] == [0x0b, 0x02]
        && flags & 0x0002 != 0
        && flags & 0x2000 == 0
}
