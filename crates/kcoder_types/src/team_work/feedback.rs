//! Versioned source references and the fixed implementation / review workflow.
//! Descriptions and file contents stay with their respective owners.
use super::{TeamGraph, TeamNode, TeamPriority, valid_id};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

macro_rules! record {
    ($name:ident,$($key:ident:$value:ty),+) => {
        #[derive(Debug,Clone,PartialEq,Eq,Serialize,Deserialize)]
        #[cfg_attr(feature="json-schema",derive(schemars::JsonSchema))]
        #[serde(deny_unknown_fields,rename_all="camelCase")]
        pub struct $name {$(pub $key:$value),+}
    }
}

record!(TeamFeedbackSpec, issue:String,sources:Vec<String>,source_digest:String,
    grade:String,implement:String,review:String,path:String,line:u32,file_digest:String);
record!(TeamFeedbackAssignment,parent_id:String,parent_revision:u64,base:String,
    reviewer:String,reviewer_key:String,spec:TeamFeedbackSpec);
record!(TeamFeedbackDecision,request_id:String,revision:u64,result_id:String,head:String,decision:String,signature:String);
record!(TeamFeedbackRecord,assignment:TeamFeedbackAssignment,receipt:Option<TeamFeedbackDecision>);

pub fn lower_hex(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn commit(text: &str) -> bool {
    (lower_hex(text, 40) || lower_hex(text, 64)) && !text.bytes().all(|b| b == b'0')
}

pub fn source_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 256
        && path.split('/').all(|part| {
            !part.starts_with(['.', '-'])
                && !part.is_empty()
                && part.len() <= 100
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        })
        && path.rsplit_once('.').is_some_and(|(_, suffix)| {
            matches!(
                suffix,
                "js" | "jsx"
                    | "ts"
                    | "tsx"
                    | "mjs"
                    | "cjs"
                    | "py"
                    | "rs"
                    | "go"
                    | "java"
                    | "c"
                    | "cc"
                    | "cpp"
                    | "h"
                    | "hpp"
                    | "swift"
                    | "kt"
                    | "cs"
                    | "rb"
                    | "php"
                    | "vue"
                    | "svelte"
                    | "css"
                    | "html"
                    | "sql"
            )
        })
}

fn code(value: &str) -> bool {
    valid_id(value)
        && value.len() <= 48
        && !value
            .as_bytes()
            .windows(7)
            .any(|s| s.iter().all(u8::is_ascii_digit))
}

impl TeamFeedbackAssignment {
    pub fn valid(&self) -> bool {
        let s = &self.spec;
        valid_id(&self.parent_id)
            && self.parent_revision > 0
            && commit(&self.base)
            && valid_id(&self.reviewer)
            && lower_hex(&self.reviewer_key, 64)
            && self.reviewer_key.bytes().any(|b| b != b'0')
            && code(&s.issue)
            && (1..=100).contains(&s.sources.len())
            && s.sources.iter().all(|r| code(r))
            && s.sources.windows(2).all(|v| v[0] < v[1])
            && lower_hex(&s.source_digest, 64)
            && valid_id(&s.implement)
            && valid_id(&s.review)
            && s.implement != s.review
            && matches!(s.grade.as_str(), "P0" | "P1" | "P2" | "P3")
            && source_path(&s.path)
            && (1..=262144).contains(&s.line)
            && lower_hex(&s.file_digest, 64)
    }

    pub fn request_id(&self) -> String {
        let key = serde_json::to_vec(&(&self.parent_id, &self.spec.issue)).expect("string pair");
        format!("feedback-{:x}", Sha256::digest(key))
    }

    pub fn plan(&self, parent: &TeamGraph) -> Option<(String, Vec<TeamNode>)> {
        if !self.valid()
            || parent.graph_id != self.parent_id
            || parent.graph_revision != self.parent_revision
        {
            return None;
        }
        let s = &self.spec;
        let node = |source: &str, id: &str, deps: Vec<String>| {
            let mut n = parent
                .nodes
                .iter()
                .find(|n| n.node_id == source && n.scope_ref.as_deref() != Some("prepare"))?
                .clone();
            n.node_id = id.to_owned();
            n.depends_on = deps;
            n.priority = Some(match s.grade.as_str() {
                "P0" | "P1" => TeamPriority::High,
                "P3" => TeamPriority::Low,
                _ => TeamPriority::Normal,
            });
            Some(n)
        };
        let title = format!(
            "[{}][{}] {}",
            s.grade,
            s.issue,
            s.sources.join(", ").chars().take(360).collect::<String>()
        );
        Some((
            title,
            vec![
                node(&s.implement, "implement", vec![])?,
                node(&s.review, "review", vec!["implement".into()])?,
            ],
        ))
    }
}
