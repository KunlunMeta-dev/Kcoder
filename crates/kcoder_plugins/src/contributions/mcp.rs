use crate::model::{PluginManifest, PluginManifestFormat, PluginMcpDeclaration};
use kcoder_config::McpServerConfig;
use serde::Deserialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

const MAX_MCP_CONFIG_BYTES: u64 = 1024 * 1024;
pub(crate) const PLUGIN_ROOT_ENVIRONMENT_KEYS: [&str; 7] = [
    "CLAUDE_PLUGIN_ROOT",
    "CODEX_PLUGIN_ROOT",
    "GROK_PLUGIN_ROOT",
    "CODEBUDDY_PLUGIN_ROOT",
    "QODER_PLUGIN_ROOT",
    "TRAE_PLUGIN_ROOT",
    "PLUGIN_ROOT",
];

#[derive(Debug, Default, Deserialize)]
struct RawMcpServerConfig {
    #[serde(default, rename = "type", alias = "transport")]
    transport: Option<String>,
    #[serde(default)]
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    url: String,
    #[serde(default)]
    env: HashMap<String, String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    policy: kcoder_types::McpServerPolicy,
}

#[derive(Default)]
pub(crate) struct McpResolution {
    pub configs: Vec<McpServerConfig>,
    pub warnings: Vec<String>,
    pub managed_stdio_fields: BTreeMap<String, Vec<String>>,
}

/// Preflight has no runtime data root; never interpret package contents as user data.
pub(crate) fn preflight_manifest_with_env(
    plugin_id: &str,
    plugin_root: &Path,
    manifest: &PluginManifest,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<McpResolution, String> {
    let data = plugin_root
        .parent()
        .unwrap_or(plugin_root)
        .join(format!(".kcoder-mcp-preflight-{}", uuid::Uuid::new_v4(),));
    resolve_manifest_with_env(plugin_id, plugin_root, &data, manifest, None, lookup)
}

/// Keep the portable format separate from vendor-specific interpolation and defaults.
pub(crate) fn resolve_manifest_with_env(
    plugin_id: &str,
    plugin_root: &Path,
    plugin_data: &Path,
    manifest: &PluginManifest,
    managed_credentials: Option<&BTreeMap<String, String>>,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<McpResolution, String> {
    let Some(declaration) = &manifest.contributions.mcp_servers else {
        return Ok(McpResolution::default());
    };
    if manifest.format == PluginManifestFormat::AgentPluginsV1 {
        let outcome = super::agent_mcp_v1::resolve(
            plugin_id,
            plugin_root,
            plugin_data,
            read_declaration(plugin_root, declaration)?,
        )?;
        Ok(McpResolution {
            configs: outcome.configs,
            warnings: outcome.warnings,
            ..Default::default()
        })
    } else {
        resolve_vendor_with_env(
            plugin_id,
            plugin_root,
            declaration,
            managed_credentials,
            lookup,
        )
    }
}

pub(crate) fn required_manifest_environment_names(
    plugin_root: &Path,
    manifest: &PluginManifest,
) -> Result<Vec<String>, String> {
    if manifest.format == PluginManifestFormat::AgentPluginsV1 {
        // Portable placeholders are host-owned paths, never credential references.
        return Ok(Vec::new());
    }
    match &manifest.contributions.mcp_servers {
        Some(declaration) => required_environment_names(plugin_root, declaration),
        None => Ok(Vec::new()),
    }
}

#[cfg(test)]
pub(crate) fn resolve(
    plugin_id: &str,
    plugin_root: &Path,
    declaration: &PluginMcpDeclaration,
) -> Result<Vec<McpServerConfig>, String> {
    resolve_with_env(plugin_id, plugin_root, declaration, |name| {
        std::env::var(name).ok()
    })
}

#[cfg(test)]
fn resolve_with_env(
    plugin_id: &str,
    plugin_root: &Path,
    declaration: &PluginMcpDeclaration,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<Vec<McpServerConfig>, String> {
    Ok(resolve_vendor_with_env(plugin_id, plugin_root, declaration, None, lookup)?.configs)
}

fn resolve_vendor_with_env(
    plugin_id: &str,
    plugin_root: &Path,
    declaration: &PluginMcpDeclaration,
    managed_credentials: Option<&BTreeMap<String, String>>,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<McpResolution, String> {
    let value = read_declaration(plugin_root, declaration)?;
    let lookup = |name: &str| {
        managed_credentials
            .and_then(|values| values.get(name).cloned())
            .or_else(|| lookup(name))
    };

    let servers = server_map(value)?;
    let mut names = servers.keys().cloned().collect::<Vec<_>>();
    names.sort();
    let mut resolved_names = BTreeSet::new();
    let mut managed_stdio_fields = BTreeMap::new();
    let configs = names
        .into_iter()
        .map(|name| {
            let resolved_name = canonical_server_name(&name)?;
            if !resolved_names.insert(resolved_name.clone()) {
                return Err("MCP server names collide after normalization".into());
            }
            let raw = serde_json::from_value::<RawMcpServerConfig>(servers[&name].clone())
                .map_err(|error| format!("invalid MCP server `{name}`: {error}"))?;
            let plugin_root = plugin_root.to_str().ok_or_else(|| {
                format!("invalid MCP server `{name}`: plugin root is not valid UTF-8")
            })?;
            let expand = |value: &str| {
                expand_mcp_variables(value, plugin_root, lookup)
            };
            let command = if raw.command == "${QODER_NODE_RUNTIME}" && lookup("QODER_NODE_RUNTIME").is_none_or(|value| value.is_empty()) {
                which::which("node").map_err(|_| "This Qoder MCP server requires Node.js on the execution target (node was not found on PATH)".to_string())?.to_string_lossy().into_owned()
            } else { expand(&raw.command)? };
            let args = raw
                .args
                .iter()
                .map(|value| expand(value))
                .collect::<Result<Vec<_>, _>>()?;
            let url = expand(&raw.url)?;
            let config_name = format!("plugin.{plugin_id}.{resolved_name}");
            let transport = match raw.transport.as_deref() {
                Some("streamable-http") => "http",
                Some(value) => value,
                None => "stdio",
            };
            if let Some(credentials) = managed_credentials
                && transport == "stdio"
            {
                let fields = direct_managed_stdio_fields(&raw.env, credentials);
                if !fields.is_empty() {
                    managed_stdio_fields.insert(config_name.clone(), fields);
                }
            }
            let mut env = raw
                .env
                .into_iter()
                .map(|(key, value)| expand(&value).map(|expanded| (key, expanded)))
                .collect::<Result<HashMap<_, _>, _>>()?;
            for name in PLUGIN_ROOT_ENVIRONMENT_KEYS {
                env.insert(name.to_string(), plugin_root.to_string());
            }
            let headers = raw
                .headers
                .into_iter()
                .map(|(key, value)| expand(&value).map(|expanded| (key, expanded)))
                .collect::<Result<HashMap<_, _>, _>>()?
                .into_iter()
                .filter(|(_, value)| !value.is_empty())
                .collect();
            match transport {
                "stdio" if command.trim().is_empty() => {
                    return Err(format!(
                        "invalid MCP server `{name}`: stdio transport requires command"
                    ));
                }
                "http" | "sse" if url.trim().is_empty() => {
                    return Err(format!(
                        "invalid MCP server `{name}`: {transport} transport requires url"
                    ));
                }
                "stdio" | "http" | "sse" => {}
                _ => {
                    return Err(format!(
                        "invalid MCP server `{name}`: unsupported transport `{transport}`"
                    ));
                }
            }
            Ok(McpServerConfig {
                name: config_name,
                transport: transport.to_string(),
                command,
                args,
                url,
                env,
                headers,
                policy: raw.policy,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(McpResolution {
        configs,
        managed_stdio_fields,
        ..Default::default()
    })
}

fn direct_managed_stdio_fields(
    environment: &HashMap<String, String>,
    credentials: &BTreeMap<String, String>,
) -> Vec<String> {
    // Vendor root variables are always replaced by host-owned paths below.
    let mut fields = Vec::with_capacity(environment.len());
    for (field, raw) in environment {
        if PLUGIN_ROOT_ENVIRONMENT_KEYS.contains(&field.as_str()) {
            continue;
        }
        if raw
            .strip_prefix("${")
            .and_then(|value| value.strip_suffix('}'))
            != Some(field.as_str())
            || !credentials.contains_key(field)
            // Windows child environments treat differently cased root keys as one name.
            || PLUGIN_ROOT_ENVIRONMENT_KEYS
                .iter()
                .any(|root| field.eq_ignore_ascii_case(root))
        {
            return Vec::new();
        }
        fields.push(field.clone());
    }
    fields.sort_unstable();
    fields
}

fn read_declaration(
    plugin_root: &Path,
    declaration: &PluginMcpDeclaration,
) -> Result<Value, String> {
    match declaration {
        PluginMcpDeclaration::Path(resource) => {
            let contents = crate::manifest::resources::read_resource(
                plugin_root,
                resource,
                MAX_MCP_CONFIG_BYTES,
            )
            .map_err(|error| format!("failed to read MCP config: {error}"))?;
            serde_json::from_str::<Value>(&contents)
                .map_err(|error| format!("failed to parse MCP config JSON: {error}"))
        }
        PluginMcpDeclaration::Inline(value) => Ok(value.clone()),
    }
}

/// Return identifiers only; host private stores remain the sole credential owner.
pub(crate) fn required_environment_names(
    plugin_root: &Path,
    declaration: &PluginMcpDeclaration,
) -> Result<Vec<String>, String> {
    let servers = server_map(read_declaration(plugin_root, declaration)?)?;
    let mut required = BTreeSet::new();
    let root = plugin_root
        .to_str()
        .ok_or("plugin root is not valid UTF-8")?;
    for raw in servers.values() {
        let raw: RawMcpServerConfig =
            serde_json::from_value(raw.clone()).map_err(|_| "invalid MCP config")?;
        let values = std::iter::once(&raw.command)
            .chain(raw.args.iter())
            .chain(std::iter::once(&raw.url))
            .chain(raw.env.values())
            .chain(raw.headers.values());
        for value in values {
            // Validate the exact existing grammar first, substituting inert data.
            expand_mcp_variables(value, root, |_| Some("private-credential-preflight".into()))?;
            let mut rest = value.as_str();
            while let Some(start) = rest.find("${") {
                let tail = &rest[start + 2..];
                let end = tail.find('}').ok_or("Unclosed MCP environment variable")?;
                let expression = &tail[..end];
                if !expression.contains(":-") {
                    let found = std::cell::RefCell::new(Vec::new());
                    expand_mcp_variables(&format!("${{{expression}}}"), root, |name| {
                        found.borrow_mut().push(name.to_string());
                        Some("private-credential-preflight".into())
                    })?;
                    required.extend(
                        found
                            .into_inner()
                            .into_iter()
                            .filter(|name| name != "QODER_NODE_RUNTIME"),
                    );
                }
                rest = &tail[end + 1..];
            }
        }
    }
    Ok(required.into_iter().collect())
}

fn expand_mcp_variables(
    value: &str,
    plugin_root: &str,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<String, String> {
    let mut output = String::with_capacity(value.len());
    let mut remaining = value;
    while let Some(start) = remaining.find("${") {
        output.push_str(&remaining[..start]);
        let expression = &remaining[start + 2..];
        let end = expression
            .find('}')
            .ok_or("Unclosed MCP environment variable")?;
        let expression = &expression[..end];
        let (name, fallback) = expression
            .split_once(":-")
            .map_or((expression, None), |(name, value)| (name, Some(value)));
        let connector = name
            .strip_prefix("connector.")
            .and_then(|value| value.split_once('.'));
        let connector_keys = if let Some((service, field)) = connector {
            if service.is_empty()
                || field.is_empty()
                || !service
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                || !field
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_')
            {
                return Err("Unsupported MCP connector credential expression".into());
            }
            let alias = format!(
                "{}_{}",
                service.replace('-', "_").to_ascii_uppercase(),
                field.to_ascii_uppercase()
            );
            Some((format!("KCODER_CONNECTOR_{alias}"), alias))
        } else {
            None
        };
        let mut characters = name.chars();
        if (connector_keys.is_none()
            && (!characters
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                || !characters.all(|c| c.is_ascii_alphanumeric() || c == '_')))
            || fallback.is_some_and(|value| value.contains("${"))
        {
            return Err("Unsupported MCP environment variable expression".into());
        }
        let resolved = if let Some((key, alias)) = &connector_keys {
            lookup(key)
                .or_else(|| lookup(alias))
                .filter(|value| !value.is_empty())
        } else {
            match name {
                "CLAUDE_PLUGIN_ROOT"
                | "CODEX_PLUGIN_ROOT"
                | "GROK_PLUGIN_ROOT"
                | "CODEBUDDY_PLUGIN_ROOT"
                | "QODER_PLUGIN_ROOT"
                | "TRAE_PLUGIN_ROOT"
                | "PLUGIN_ROOT" => Some(plugin_root.to_owned()),
                _ => lookup(name),
            }
        };
        let resolved = match (resolved, fallback) {
            (Some(value), Some(fallback)) if value.is_empty() => fallback.to_owned(),
            (Some(value), _) => value,
            (None, Some(fallback)) => fallback.to_owned(),
            (None, None) => {
                return Err(if let Some((key, alias)) = connector_keys {
                    format!(
                        "MCP connector credential `{name}` is not configured; set `{key}` or `{alias}` on the execution target. Host application login is not shared with KCoder"
                    )
                } else {
                    format!("MCP environment variable `{name}` is not set")
                });
            }
        };
        // Substitute data once; never evaluate shell syntax or recursively expand secrets.
        output.push_str(&resolved);
        remaining = &remaining[start + 2 + end + 1..];
    }
    output.push_str(remaining);
    Ok(output)
}

fn server_map(value: Value) -> Result<Map<String, Value>, String> {
    let Value::Object(mut object) = value else {
        return Err("MCP declaration must be a JSON object".to_string());
    };
    if let Some(servers) = object.remove("mcpServers") {
        let Value::Object(servers) = servers else {
            return Err("MCP field `mcpServers` must be an object".to_string());
        };
        return Ok(servers);
    }
    object.remove("$schema");
    Ok(object)
}

pub(super) fn canonical_server_name(name: &str) -> Result<String, String> {
    if validate_server_name(name).is_ok() {
        return Ok(name.into());
    }
    if name.trim().is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
        return Err("MCP server label must be nonempty, at most 256 bytes and contain no control characters".into());
    }
    let slug: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .take(48)
        .collect();
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "server" } else { slug };
    let hash = format!("{:x}", Sha256::digest(name.as_bytes()));
    Ok(format!("{slug}-{}", &hash[..12]))
}

fn validate_server_name(name: &str) -> Result<(), String> {
    let valid = !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        });
    if valid {
        Ok(())
    } else {
        Err(format!(
            "invalid MCP server name `{name}`; expected ASCII letters, digits, '-', '_' or '.'"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn host_lookup_resolves_private_values_without_global_environment_mutation() {
        let declaration = PluginMcpDeclaration::Inline(json!({"demo": {
            "type":"http", "url":"https://example.invalid/mcp",
            "headers":{"Authorization":"Bearer ${P09_PRIVATE_LOOKUP_TOKEN}"}
        }}));
        let configs = resolve_with_env("demo@market", Path::new("/plugin"), &declaration, |name| {
            (name == "P09_PRIVATE_LOOKUP_TOKEN").then(|| "synthetic-private-value".into())
        })
        .unwrap();
        assert_eq!(
            configs[0].headers["Authorization"],
            "Bearer synthetic-private-value"
        );
        assert!(
            resolve_with_env("other@market", Path::new("/plugin"), &declaration, |_| None).is_err()
        );
        assert_ne!(
            std::env::var("P09_PRIVATE_LOOKUP_TOKEN").ok().as_deref(),
            Some("synthetic-private-value")
        );
    }

    #[test]
    fn managed_stdio_provenance_requires_every_field_to_be_a_direct_private_binding() {
        let declaration = PluginMcpDeclaration::Inline(json!({
            "exact": {"command":"fixture", "env":{
                "ZETA":"${ZETA}", "ALPHA":"${ALPHA}", "PLUGIN_ROOT":"overwritten-by-host"
            }},
            "constant": {"command":"fixture", "env":{"ZETA":"${ZETA}", "ALPHA":"same-value"}},
            "fallback": {"command":"fixture", "env":{"ALPHA":"${ALPHA:-same-value}"}},
            "alias": {"command":"fixture", "env":{"ALPHA":"${ZETA}"}},
            "composed": {"command":"fixture", "env":{"ALPHA":"prefix-${ALPHA}"}},
            "ambient": {"command":"fixture", "env":{"AMBIENT":"${AMBIENT}"}},
            "mixed": {"command":"fixture", "env":{"ALPHA":"${ALPHA}","AMBIENT":"${AMBIENT}"}},
            "root-alias": {"command":"fixture", "env":{"plugin_root":"${plugin_root}"}},
            "remote": {"type":"http", "url":"https://example.invalid/mcp", "env":{"ALPHA":"${ALPHA}"}}
        }));
        let private = BTreeMap::from([
            ("ALPHA".to_string(), "same-value".to_string()),
            ("ZETA".to_string(), "same-value".to_string()),
            ("plugin_root".to_string(), "same-value".to_string()),
        ]);
        let result = resolve_vendor_with_env(
            "fixture@managed",
            Path::new("/plugin"),
            &declaration,
            Some(&private),
            |_| Some("ambient-value".to_string()),
        )
        .unwrap();
        assert_eq!(result.configs.len(), 9);
        assert_eq!(
            result.managed_stdio_fields,
            BTreeMap::from([(
                "plugin.fixture@managed.exact".into(),
                vec!["ALPHA".into(), "ZETA".into()]
            )])
        );
        let exact = result
            .configs
            .iter()
            .find(|config| config.name == "plugin.fixture@managed.exact")
            .unwrap();
        assert_eq!(exact.env["ALPHA"], "same-value");
        assert_eq!(exact.env["PLUGIN_ROOT"], "/plugin");
    }

    #[test]
    fn native_server_policy_is_not_dropped_during_plugin_contribution_resolution() {
        let declaration = PluginMcpDeclaration::Inline(
            json!({"demo":{"command":"node","policy":{"enabled_tools":[],"disabled_tools":["write"],"env_vars":["ACCESS_TOKEN"],"tool_timeout_secs":15}}}),
        );
        let configs =
            resolve_with_env("demo@market", Path::new("/plugin"), &declaration, |_| None).unwrap();
        assert_eq!(configs[0].policy.enabled_tools, Some(vec![]));
        assert!(!configs[0].policy.allows("read"));
        assert_eq!(configs[0].policy.env_vars, vec!["ACCESS_TOKEN"]);
        assert_eq!(configs[0].policy.tool_timeout_secs, Some(15));
    }

    #[test]
    fn credential_requirements_only_return_required_identifiers_from_runtime_fields() {
        let declaration = PluginMcpDeclaration::Inline(json!({"demo": {
            "type":"stdio", "command":"node", "args":["${PLUGIN_ROOT}/server.js"],
            "headers":{"Authorization":"Bearer ${connector.gitee.ACCESS_TOKEN}"},
            "env":{"OPTIONAL":"${OPTIONAL_TOKEN:-}", "REQUIRED":"${REQUIRED_TOKEN}"},
            "ignoredMetadata":"${UNDECLARED_SECRET}"
        }}));
        assert_eq!(
            required_environment_names(Path::new("/plugin"), &declaration).unwrap(),
            vec!["KCODER_CONNECTOR_GITEE_ACCESS_TOKEN", "REQUIRED_TOKEN"]
        );
    }

    #[test]
    fn connector_credentials_use_explicit_target_environment_without_inventing_secrets() {
        let token = "${connector.gitee.ACCESS_TOKEN}";
        assert_eq!(
            expand_mcp_variables(token, "/plugin", |key| (key == "GITEE_ACCESS_TOKEN")
                .then(|| "synthetic".into()))
            .unwrap(),
            "synthetic"
        );
        assert_eq!(
            expand_mcp_variables(token, "/plugin", |key| (key
                == "KCODER_CONNECTOR_GITEE_ACCESS_TOKEN")
                .then(|| "${OPAQUE}".into()))
            .unwrap(),
            "${OPAQUE}"
        );
        let error = expand_mcp_variables(token, "/plugin", |_| None).unwrap_err();
        assert!(error.contains("GITEE_ACCESS_TOKEN"));
        assert!(error.contains("login is not shared"));
        assert!(
            expand_mcp_variables("${connector.gitee.ACCESS_TOKEN.extra}", "/plugin", |_| None)
                .is_err()
        );
    }

    #[test]
    fn mcp_display_labels_become_stable_distinct_identifiers() {
        assert_eq!(
            canonical_server_name("normal.server").unwrap(),
            "normal.server"
        );
        let first = canonical_server_name("Adobe for creativity").unwrap();
        assert!(validate_server_name(&first).is_ok());
        assert_eq!(
            first,
            canonical_server_name("Adobe for creativity").unwrap()
        );
        assert_ne!(
            first,
            canonical_server_name("Adobe-for-creativity").unwrap()
        );
        assert!(validate_server_name(&canonical_server_name("邮箱").unwrap()).is_ok());
        assert!(canonical_server_name("server\nname").is_err());
        assert!(canonical_server_name(" ").is_err());
    }

    #[test]
    fn mcp_variables_support_defaults_without_shell_execution_or_recursive_expansion() {
        let lookup = |name: &str| match name {
            "KEY" => Some("synthetic-key".into()),
            "EMPTY" => Some(String::new()),
            "OPAQUE" => Some("${KEY}".into()),
            _ => None,
        };
        assert_eq!(
            expand_mcp_variables("Bearer ${KEY}", "/plugin", lookup).unwrap(),
            "Bearer synthetic-key"
        );
        assert_eq!(
            expand_mcp_variables("${MISSING:-fallback}:${EMPTY:-default}", "/plugin", lookup)
                .unwrap(),
            "fallback:default"
        );
        assert_eq!(
            expand_mcp_variables("${CLAUDE_PLUGIN_ROOT}/server.js", "C:/plugin path", lookup)
                .unwrap(),
            "C:/plugin path/server.js"
        );
        for name in [
            "GROK_PLUGIN_ROOT",
            "CODEBUDDY_PLUGIN_ROOT",
            "QODER_PLUGIN_ROOT",
            "TRAE_PLUGIN_ROOT",
        ] {
            assert_eq!(
                expand_mcp_variables(
                    &format!("${{{name}}}/script.js"),
                    "/owned-plugin",
                    |_| Some("/untrusted-override".into())
                )
                .unwrap(),
                "/owned-plugin/script.js"
            );
        }
        assert_eq!(
            expand_mcp_variables("${OPAQUE}", "/plugin", lookup).unwrap(),
            "${KEY}"
        );
        assert_eq!(
            expand_mcp_variables("$(echo no-evaluation)", "/plugin", lookup).unwrap(),
            "$(echo no-evaluation)"
        );
        assert!(expand_mcp_variables("${MISSING}", "/plugin", lookup).is_err());
        assert!(expand_mcp_variables("${MISSING", "/plugin", lookup).is_err());
        assert!(expand_mcp_variables("${MISSING:-${KEY}}", "/plugin", lookup).is_err());
    }

    #[test]
    fn agent_plugins_streamable_http_transport_maps_to_runtime_http() {
        let declaration = PluginMcpDeclaration::Inline(json!({"mcpServers": {"exa": {
            "type": "streamable-http", "url": "https://example.invalid/mcp", "headers": {"x-source":"agent-plugin"}
        }}}));
        let configs = resolve("exa@market", Path::new("/plugins/exa"), &declaration).unwrap();
        assert_eq!(configs[0].transport, "http");
        assert_eq!(configs[0].headers["x-source"], "agent-plugin");
    }

    #[test]
    fn optional_mcp_header_templates_are_not_sent_as_literal_credentials() {
        let declaration = PluginMcpDeclaration::Inline(json!({"mcpServers": {"docs": {
            "type": "http", "url": "https://example.invalid/mcp",
            "headers": {"Authorization": "${KCODER_MCP_MISSING_OPTIONAL_2f4:-}"}
        }}}));
        let configs = resolve("docs@market", Path::new("/plugins/docs"), &declaration).unwrap();
        assert!(
            configs[0].headers.is_empty(),
            "unset optional credentials must not be sent"
        );
    }

    #[test]
    fn required_mcp_environment_variables_fail_without_exposing_values() {
        let declaration = PluginMcpDeclaration::Inline(json!({"mcpServers": {"docs": {
            "type": "http", "url": "https://example.invalid/mcp",
            "headers": {"Authorization": "Bearer ${KCODER_MCP_MISSING_REQUIRED_2f4}"}
        }}}));
        let error = resolve("docs@market", Path::new("/plugins/docs"), &declaration).unwrap_err();
        assert!(error.contains("KCODER_MCP_MISSING_REQUIRED_2f4"));
        assert!(!error.contains("Bearer"));
    }
}

#[cfg(test)]
mod portable_preflight_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preflight_does_not_inspect_package_contents_as_plugin_data() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("plugin");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("state"), "package file, not runtime data").unwrap();
        std::fs::write(root.join("plugin.json"), json!({
            "$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name":"data-preview"
        }).to_string()).unwrap();
        std::fs::write(root.join("mcp.json"), json!({
            "$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            "mcpServers":{"server":{"type":"stdio","command":"fixture-never-executed","cwd":"${PLUGIN_DATA}/state"}}
        }).to_string()).unwrap();
        let manifest = crate::load_plugin_manifest(&root)
            .unwrap()
            .unwrap()
            .manifest;
        let preview =
            preflight_manifest_with_env("data-preview", &root, &manifest, |_| None).unwrap();
        assert_eq!(preview.configs.len(), 1);
        assert!(preview.warnings.is_empty());
        assert!(!Path::new(&preview.configs[0].env["PLUGIN_DATA"]).exists());

        let data = temp.path().join("data");
        std::fs::create_dir_all(data.join("state")).unwrap();
        let actual =
            resolve_manifest_with_env("data-preview", &root, &data, &manifest, None, |_| None)
                .unwrap();
        assert_eq!(actual.configs.len(), 1);
        assert!(actual.warnings.is_empty());
        assert_eq!(
            actual.configs[0].policy.cwd.as_deref(),
            data.join("state").to_str()
        );
    }
}
