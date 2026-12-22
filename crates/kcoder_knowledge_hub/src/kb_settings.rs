use crate::adapter::KbPatch;
use crate::upload::sha256_hex;
use kcoder_types::knowledge_hub::KnowledgeHubKnowledgeBase;
use serde_json::{Value, json};

const DIGEST_PREFIX: &str = "kb-settings-v1:";

fn collect_paths(value: &Value, parent: &str, paths: &mut Vec<String>) {
    if let Value::Object(fields) = value {
        for (field, child) in fields {
            collect_paths(child, &format!("{parent}/{field}"), paths);
        }
    } else {
        paths.push(parent.to_owned());
    }
}

fn values_digest(value: &Value, paths: impl Iterator<Item = impl AsRef<str>>) -> Option<String> {
    let fields = paths
        .map(|path| value.pointer(path.as_ref()))
        .collect::<Option<Vec<_>>>()?;
    Some(sha256_hex(&serde_json::to_vec(&fields).ok()?))
}

/// Journal only the names and hash of edited values. Never retain the answer prompt.
pub(crate) fn digest(patch: &KbPatch) -> String {
    let value = json!(patch);
    let mut paths = Vec::new();
    collect_paths(&value, "", &mut paths);
    let hash = values_digest(&value, paths.iter()).expect("paths came from the patch");
    format!("{DIGEST_PREFIX}{}:{hash}", paths.join(","))
}

/// `None` is a legacy metadata-only operation. Failure to verify a settings write is
/// indeterminate, since a subsequent writer may have changed the server's values again.
pub(crate) fn matches(requested: &str, current: &KnowledgeHubKnowledgeBase) -> Option<bool> {
    let encoded = requested.strip_prefix(DIGEST_PREFIX)?;
    let Some((paths, hash)) = encoded.split_once(':') else {
        return Some(false);
    };
    let current = json!({
        "name": current.name,
        "description": current.description,
        "classification": current.classification,
        "workspaceReadable": current.workspace_readable,
        "settings": current.settings,
    });
    Some(values_digest(&current, paths.split(',')).as_deref() == Some(hash))
}
