//! Pinned Octop templates are inert text; copying never installs executable skills.
use super::*;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, sync::LazyLock};

const REVISION: &str = "dd9dce470844c25d59effb50615bb3c667ea25cd";
#[derive(Deserialize)]
struct Snapshot {
    revision: String,
    items: Vec<Preset>,
}
#[derive(Deserialize)]
struct Preset {
    id: String,
    label: BTreeMap<String, String>,
    description: BTreeMap<String, String>,
    welcome_message: BTreeMap<String, String>,
    icon_url: String,
    color: String,
    file_contents: Vec<PresetFile>,
}
#[derive(Deserialize)]
struct PresetFile {
    name: String,
    content: String,
}
static SNAPSHOT: LazyLock<Snapshot> = LazyLock::new(|| {
    let value: Snapshot =
        serde_json::from_str(include_str!("../../../../../resources/octop/experts.json"))
            .expect("versioned Octop template JSON must decode");
    assert_eq!(value.revision, REVISION);
    value
});

fn localized(values: &BTreeMap<String, String>, language: &str) -> String {
    values
        .get(if language.starts_with("zh") {
            "zh"
        } else {
            "en"
        })
        .or_else(|| values.get("zh"))
        .cloned()
        .unwrap_or_default()
}

pub fn builtin_octop_definitions(language: &str) -> Vec<AgentDefinition> {
    SNAPSHOT.items.iter().enumerate().map(|(rank, item)| {
        let instructions = item.file_contents.iter()
            .find(|file| file.name == "SOUL.md")
            .or_else(|| item.file_contents.iter().find(|file| file.name == "AGENTS.md"))
            .map(|file| file.content.clone())
            .unwrap_or_else(|| localized(&item.description, language));
        AgentDefinition {
            schema_version: 1,
            id: format!("builtin.octop.{}", item.id),
            scope: AgentDefinitionScope::Personal,
            title: localized(&item.label, language),
            // Product copy belongs in the catalog projection, not the pinned source.
            description: match (item.id.as_str(), language.starts_with("zh")) {
                ("general-assistant", true) => "友好的通用助手，适合日常对话和初次使用。".into(),
                ("general-assistant", false) => "A friendly general assistant for everyday conversations.".into(),
                _ => localized(&item.description, language),
            },
            language: language.into(),
            input_schema: json!({"type":"object", "x-kcoder-expert":{
                "catalogue":"octop", "sourceId":item.id, "rank":rank,
                "avatarPreset":format!("octop:{}",item.icon_url.rsplit('/').next().unwrap_or_default()),
                "color":item.color, "welcome":localized(&item.welcome_message, language)
            }}),
            instructions,
            skills: vec![],
            capabilities: vec![],
            resources: vec![],
            workflow_ref: None,
            model_selection: AgentModelSelection::InheritCurrent,
            allowed_tools: None,
            output_kinds: vec![AgentOutputKind::Document],
            acceptance_criteria: vec![if language.starts_with("zh") {
                "根据任务要求核对结果".into()
            } else { "Review the result against the request".into() }],
            external_send: AgentExternalSend::Deny,
        }
    }).collect()
}

/// The trusted versioned snapshot supplies every file, including bundled licenses.
/// Callers still validate each path/hash and commit via the normal ResourceStore lock.
pub fn builtin_octop_package(id: &str) -> Option<(AgentDefinitionPackage, BuiltinExpertFiles)> {
    let slug = id.strip_prefix("builtin.octop.")?;
    let item = SNAPSHOT.items.iter().find(|item| item.id == slug)?;
    let files: Vec<_> = item
        .file_contents
        .iter()
        .map(|file| (file.name.clone(), file.content.as_bytes().to_vec()))
        .collect();
    let entries: Vec<_> = files
        .iter()
        .map(|(path, bytes)| AgentResourceFile {
            path: path.clone(),
            bytes: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
        })
        .collect();
    let skills = entries
        .iter()
        .filter_map(|file| file.path.strip_prefix("skills/"))
        .filter_map(|path| path.strip_suffix("/SKILL.md"))
        .map(str::to_owned)
        .collect();
    Some((
        AgentDefinitionPackage {
            source: "octop-builtin".into(),
            slug: slug.into(),
            package_sha256: format!("{:x}", Sha256::digest(serde_json::to_vec(&entries).ok()?)),
            skill_slugs: skills,
            files: entries,
        },
        files,
    ))
}

type BuiltinExpertFiles = Vec<(String, Vec<u8>)>;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pinned_templates_keep_files_and_licenses_without_execution_authority() {
        for language in ["zh-CN", "en"] {
            let definitions = builtin_octop_definitions(language);
            assert_eq!(definitions.len(), 22);
            let general = definitions
                .iter()
                .find(|item| item.id == "builtin.octop.general-assistant")
                .unwrap();
            assert_eq!(
                general.description,
                if language == "zh-CN" {
                    "友好的通用助手，适合日常对话和初次使用。"
                } else {
                    "A friendly general assistant for everyday conversations."
                }
            );
            for definition in definitions {
                definition.validate().unwrap();
                assert_eq!(definition.allowed_tools, None);
                assert_eq!(definition.external_send, AgentExternalSend::Deny);
                assert!(definition.capabilities.is_empty());
                let (package, files) = builtin_octop_package(&definition.id).unwrap();
                assert!(!files.is_empty());
                assert_eq!(package.files.len(), files.len());
                for (entry, (name, bytes)) in package.files.iter().zip(&files) {
                    assert_eq!(&entry.path, name);
                    assert_eq!(entry.sha256, format!("{:x}", Sha256::digest(bytes)));
                }
            }
        }
        let (office, _) = builtin_octop_package("builtin.octop.office-automation").unwrap();
        assert!(
            office
                .files
                .iter()
                .any(|file| file.path == "skills/docx/LICENSE.txt")
        );
        assert!(builtin_octop_package("personal.untrusted").is_none());
    }
}
