//! Optional vendor display metadata. An index never grants access to a transcript.
use super::{Entry, canonical_uuid, preview::title_field};
use kcoder_config::PrivateDirectory;
use kcoder_types::migration::MigrationSourceKind;
use serde_json::Value;
use std::{
    collections::HashMap,
    ffi::OsStr,
    io::{Read, Seek, SeekFrom},
};

const INDEX_LIMIT: u64 = 4 * 1024 * 1024;
pub(super) const DISCOVERY_LIMIT: u64 = 16 * 1024 * 1024;

pub(super) fn load(
    directory: &PrivateDirectory,
    source: MigrationSourceKind,
    entries: &[Entry],
    remaining: &mut u64,
    check: &mut impl FnMut() -> bool,
) -> Option<HashMap<String, String>> {
    let limit = INDEX_LIMIT.min(*remaining);
    if entries.is_empty() || limit == 0 {
        return None;
    }
    let name = match source {
        MigrationSourceKind::Codex => "session_index.jsonl",
        MigrationSourceKind::ClaudeCode => "sessions-index.json",
    };
    let mut file = directory
        .open_regular_file_snapshot(OsStr::new(name))
        .ok()?;
    let size = file.metadata().ok()?.len();
    if source == MigrationSourceKind::ClaudeCode && size > limit {
        return None;
    }
    let offset = size.saturating_sub(limit);
    file.seek(SeekFrom::Start(offset.saturating_sub(1))).ok()?;
    let mut bytes = Vec::new();
    let mut input = file.take(size - offset + u64::from(offset != 0));
    loop {
        if !check() {
            return None;
        }
        let read = (&mut input).take(16 * 1024).read_to_end(&mut bytes).ok()? as u64;
        *remaining = remaining.saturating_sub(read);
        if read < 16 * 1024 {
            break;
        }
    }
    let candidates: std::collections::HashSet<_> = entries
        .iter()
        .filter(|entry| entry.summary.agent_id.is_none())
        .map(|entry| entry.summary.source_session_id.as_str())
        .collect();
    let mut titles = HashMap::new();
    let mut observe = |row: &Value, id_field: &str, fields: &[&str]| {
        let id = row
            .get(id_field)
            .and_then(Value::as_str)
            .and_then(canonical_uuid);
        if let Some(id) = id.filter(|id| candidates.contains(id.as_str()))
            && let Some(title) = fields.iter().find_map(|field| title_field(row, field))
        {
            titles.insert(id, title);
        }
    };
    match source {
        MigrationSourceKind::Codex => {
            let mut lines = bytes.split(|byte| *byte == b'\n');
            if offset != 0 {
                lines.next();
            }
            for line in lines {
                if let Ok(row) = serde_json::from_slice(line) {
                    observe(&row, "id", &["thread_name"]);
                }
            }
        }
        MigrationSourceKind::ClaudeCode => {
            let value: Value = serde_json::from_slice(&bytes).ok()?;
            for row in value.get("entries")?.as_array()? {
                observe(row, "sessionId", &["customTitle", "aiTitle", "summary"]);
            }
        }
    }
    Some(titles)
}
