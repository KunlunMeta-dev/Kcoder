use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use semver::Version;
use serde::Deserialize;
use serde_json::json;
use url::{Host, Url};

use super::{COMMUNITY_MARKETPLACE, Platform, project::write_json};
use crate::{PluginId, marketplace::load_marketplace_manifest_confined};

const MAX_REGISTRY_BYTES: u64 = 1024 * 1024;
const MARKETPLACE_PATH: &str = ".agents/plugins/marketplace.json";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registry {
    schema_version: u32,
    plugins: Vec<CatalogPlugin>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CatalogPlugin {
    name: String,
    description: String,
    repository: String,
    releases: Vec<Release>,
}

#[derive(Debug, Eq, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Release {
    version: Version,
    commit: String,
    platforms: Vec<Platform>,
}

/// Validate a community registry and keep all previously accepted releases immutable.
pub fn check_catalog(registry: &Path, previous: Option<&Path>) -> Result<usize> {
    let candidate = read_registry(registry)?;
    if let Some(previous) = previous {
        let previous = read_registry(previous)?;
        for (name, old) in previous {
            let new = candidate
                .get(&name)
                .with_context(|| format!("existing plugin {name:?} was removed"))?;
            ensure!(
                old.repository == new.repository,
                "repository changed for published plugin {name:?}"
            );
            ensure!(
                new.releases.starts_with(&old.releases),
                "published releases changed for {name:?}"
            );
        }
    }
    for platform in Platform::ALL {
        marketplace_bytes(&candidate, platform)?;
    }
    Ok(candidate.len())
}

/// Export the latest supported release of each plugin in KCoder's marketplace format.
pub fn export_catalog(registry: &Path, platform: Platform, output_root: &Path) -> Result<PathBuf> {
    let candidate = read_registry(registry)?;
    let bytes = marketplace_bytes(&candidate, platform)?;
    let output = output_root.join(MARKETPLACE_PATH);
    let parent = output
        .parent()
        .context("invalid marketplace output location")?;
    fs::create_dir_all(parent)?;
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    staged.write_all(&bytes)?;
    staged.as_file().sync_all()?;
    staged
        .persist(&output)
        .context("could not publish marketplace manifest")?;
    Ok(output)
}

fn read_registry(path: &Path) -> Result<BTreeMap<String, CatalogPlugin>> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_REGISTRY_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_REGISTRY_BYTES,
        "community registry is too large"
    );
    let registry: Registry =
        serde_json::from_slice(&bytes).context("invalid community registry")?;
    ensure!(
        registry.schema_version == 1,
        "unsupported community registry version"
    );
    let mut plugins = BTreeMap::new();
    for plugin in registry.plugins {
        validate_entry(&plugin)
            .with_context(|| format!("invalid community plugin {:?}", plugin.name))?;
        let name = plugin.name.clone();
        ensure!(
            plugins.insert(name.clone(), plugin).is_none(),
            "duplicate community plugin {name:?}"
        );
    }
    Ok(plugins)
}

fn validate_entry(plugin: &CatalogPlugin) -> Result<()> {
    PluginId::new(&plugin.name, COMMUNITY_MARKETPLACE)?;
    ensure!(
        !plugin.description.trim().is_empty(),
        "description is required"
    );
    let repository = Url::parse(&plugin.repository).context("invalid repository URL")?;
    ensure!(
        repository.scheme() == "https"
            && matches!(repository.host(), Some(Host::Domain(_)))
            && repository.username().is_empty()
            && repository.password().is_none()
            && repository.query().is_none()
            && repository.fragment().is_none()
            && !repository.path().trim_matches('/').is_empty(),
        "repository must be a credential-free HTTPS Git URL"
    );
    ensure!(
        !plugin.releases.is_empty(),
        "at least one release is required"
    );
    let mut previous: Option<&Version> = None;
    for release in &plugin.releases {
        ensure!(
            previous.is_none_or(|older| older.cmp_precedence(&release.version).is_lt()),
            "release versions must be strictly increasing"
        );
        previous = Some(&release.version);
        let commit = &release.commit;
        ensure!(
            commit.len() == 40
                && commit
                    .bytes()
                    .all(|ch| ch.is_ascii_digit() || matches!(ch, b'a'..=b'f'))
                && commit.bytes().any(|ch| ch != b'0'),
            "release commit must be a full lowercase Git SHA"
        );
        let platforms: BTreeSet<_> = release.platforms.iter().collect();
        ensure!(
            !platforms.is_empty() && platforms.len() == release.platforms.len(),
            "release platforms must be present and unique"
        );
    }
    Ok(())
}

fn marketplace_bytes(
    plugins: &BTreeMap<String, CatalogPlugin>,
    platform: Platform,
) -> Result<Vec<u8>> {
    let plugins = plugins
        .values()
        .filter_map(|plugin| {
            let release = plugin
                .releases
                .iter()
                .rev()
                .find(|release| release.platforms.contains(&platform))?;
            Some(json!({
                "name": plugin.name,
                "description": plugin.description,
                "version": release.version,
                "source": {
                    "source": "git-subdir",
                    "url": plugin.repository,
                    "sha": release.commit,
                    "path": format!("releases/{}/{}", release.version, platform.name())
                }
            }))
        })
        .collect::<Vec<_>>();
    let marketplace = json!({ "name": COMMUNITY_MARKETPLACE, "plugins": plugins });
    let staging = tempfile::tempdir()?;
    let path = staging.path().join(MARKETPLACE_PATH);
    fs::create_dir_all(path.parent().context("invalid marketplace layout")?)?;
    write_json(&path, &marketplace)?;
    let validated = load_marketplace_manifest_confined(&path)?;
    ensure!(
        validated.diagnostics.is_empty(),
        "invalid generated marketplace: {:?}",
        validated.diagnostics
    );
    ensure!(
        validated.plugins.len() == plugins.len(),
        "unsupported marketplace entries"
    );
    Ok(fs::read(path)?)
}
