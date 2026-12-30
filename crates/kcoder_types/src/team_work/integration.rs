//! Local complementary branch evidence. No path here grants checkout access.
use super::valid_id;
use serde::{Deserialize, Serialize};

macro_rules! record {
    ($name:ident, $($field:ident:$ty:ty),+ $(,)?) => {
        #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
        #[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
        #[serde(rename_all="camelCase",deny_unknown_fields)]
        pub struct $name {$(pub $field:$ty),+}
    };
}

record!(TeamIntegrationSource,node_id:String,attempt_id:String,worktree_id:String);
record!(TeamIntegrationRange,path:String,line:u32,count:u32);
record!(TeamIntegrationPart,source:TeamIntegrationSource,branch:String,commit:String,ranges:Vec<TeamIntegrationRange>);
record!(TeamIntegrationNote,request_id:String,attempt_id:String,path:String,line:u32,text:String);
record!(TeamIntegrationEvent,kind:String,line:u32);
record!(TeamIntegrationRetention,
    candidate_id:String,thread_id:String,worktree_id:String,base:String,branch:String,token:String,
    request_id:Option<String>,commit:Option<String>,state:String);

impl TeamIntegrationRetention {
    /// The journal records intent only. A stored result always requires a
    /// separate, current observation of the original checkout and commit.
    pub fn valid_intent(&self, thread: &str, approved: &TeamIntegrationCandidate) -> bool {
        approved.state == TeamIntegrationState::Accepted
            && self.state == "unknown"
            && self.candidate_id == approved.id
            && self.thread_id == thread
            && valid_id(&self.worktree_id)
            && self.worktree_id != "workspace"
            && approved.parts.iter().all(|p| {
                p.source.worktree_id != self.worktree_id
                    && p.branch != self.base
                    && p.commit.as_str() != self.commit.as_deref().unwrap_or_default()
            })
            && self.branch == approved.base
            && self.branch.starts_with("kcoder/integration/")
            && branch(&self.base)
            && self.base != self.branch
            && digest(&self.token)
            && self.request_id.as_deref().is_some_and(valid_id)
            && self.commit.as_deref().is_some_and(|c| {
                oid(c)
                    && c.len() == approved.tree.len()
                    && c != approved.base_commit
                    && c != approved.tree
            })
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamIntegrationCheck {
    pub revision: String,
    pub exit_code: Option<i32>,
    pub matched: u32,
    pub passed: bool,
    pub reason: String,
    pub failures: Option<u32>,
    pub skipped: Option<u32>,
    pub cancelled: Option<u32>,
    pub todo: Option<u32>,
    pub output_sha256: String,
    pub diagnostic_sha256: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed_lines: Vec<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<TeamIntegrationEvent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamIntegrationState {
    Preview,
    Conflict,
    Checking,
    Failed,
    Verified,
    Stale,
    Unknown,
    Accepted,
}

record!(TeamIntegrationCandidate,
    id:String,graph_id:String,result_id:String,request_id:Option<String>,approval_id:Option<String>,
    base:String,base_commit:String,tree:String,test:String,parts:Vec<TeamIntegrationPart>,
    state:TeamIntegrationState,conflicts:Vec<String>,checks:Vec<TeamIntegrationCheck>,
    notes:Vec<TeamIntegrationNote>,
);

fn digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

fn oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit())
}

pub fn review_path(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && !value.starts_with('-')
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
        && value
            .split('/')
            .all(|part| !matches!(part, "." | ".." | "") && !part.eq_ignore_ascii_case(".git"))
}

fn branch(value: &str) -> bool {
    review_path(value)
        && !value.starts_with("refs/")
        && value != "HEAD"
        && !value.contains("..")
        && !value.contains("@{")
        && !value.chars().any(char::is_whitespace)
}

impl TeamIntegrationCheck {
    pub fn valid_for(&self, expected: &str) -> bool {
        let complete = self.exit_code == Some(0)
            && self.matched > 0
            && [self.failures, self.skipped, self.cancelled, self.todo]
                .iter()
                .all(|n| *n == Some(0));
        self.failed_lines.len() <= 32
            && (self.events.is_empty()
                || (self.events.len() == (self.matched as usize).min(32)
                    && self.events.iter().all(|e| {
                        e.line > 0
                            && (e.kind == "test:pass" || (!self.passed && e.kind == "test:fail"))
                    })))
            && !self.failed_lines.contains(&0)
            && self
                .failed_lines
                .iter()
                .enumerate()
                .all(|(i, line)| !self.failed_lines[..i].contains(line))
            && (self.failed_lines.is_empty()
                || (!self.passed
                    && self
                        .failures
                        .is_some_and(|n| n as usize >= self.failed_lines.len())))
            && self.revision == expected
            && digest(&self.output_sha256)
            && digest(&self.diagnostic_sha256)
            && (!self.passed || complete)
            && match self.reason.as_str() {
                "passed" => self.passed,
                "incomplete_tests" | "no_tests" | "process_failed" | "invalid_evidence" => {
                    !self.passed
                }
                _ => false,
            }
    }
}

impl TeamIntegrationCandidate {
    pub fn addresses(&self, attempt: &str, path: &str, line: u32) -> bool {
        self.parts.iter().any(|p| {
            p.source.attempt_id == attempt
                && p.ranges
                    .iter()
                    .any(|r| r.path == path && line >= r.line && line - r.line < r.count)
        })
    }

    pub fn structurally_valid(&self) -> bool {
        use TeamIntegrationState as S;
        if !digest(&self.id)
            || !valid_id(&self.graph_id)
            || !digest(&self.result_id)
            || !self.request_id.as_deref().is_none_or(valid_id)
            || !self.approval_id.as_deref().is_none_or(valid_id)
            || !branch(&self.base)
            || !oid(&self.base_commit)
            || !oid(&self.tree)
            || !review_path(&self.test)
            || ![".test.js", ".test.mjs", ".test.cjs"]
                .iter()
                .any(|end| self.test.ends_with(end))
            || self.parts.len() != 2
            || self.conflicts.len() > 50
            || self.notes.len() > 16
            || self.approval_id.is_some() != (self.state == S::Accepted)
            || self.conflicts.iter().any(|p| !review_path(p))
            || (!self.conflicts.is_empty() && self.state != S::Conflict)
        {
            return false;
        }
        let a = &self.parts[0];
        let b = &self.parts[1];
        if a.source.node_id == b.source.node_id
            || a.source.attempt_id == b.source.attempt_id
            || a.source.worktree_id == b.source.worktree_id
            || a.branch == b.branch
            || self.parts.iter().any(|p| {
                !branch(&p.branch)
                    || p.branch == self.base
                    || !oid(&p.commit)
                    || !valid_id(&p.source.node_id)
                    || !valid_id(&p.source.attempt_id)
                    || !valid_id(&p.source.worktree_id)
                    || p.source.worktree_id == "workspace"
                    || p.ranges.len() > 64
                    || p.ranges.iter().any(|r| {
                        !review_path(&r.path)
                            || r.line == 0
                            || r.count == 0
                            || r.line.checked_add(r.count).is_none()
                    })
            })
            || self.notes.iter().any(|n| {
                !valid_id(&n.request_id)
                    || n.text.trim().is_empty()
                    || n.text.len() > 1024
                    || n.text.chars().any(char::is_control)
                    || !self.addresses(&n.attempt_id, &n.path, n.line)
            })
        {
            return false;
        }
        if !self.checks.is_empty()
            && (self.checks.len() != 3
                || !self
                    .checks
                    .iter()
                    .zip([&a.commit, &b.commit, &self.tree])
                    .all(|(check, commit)| check.valid_for(commit)))
        {
            return false;
        }
        match self.state {
            S::Preview => {
                self.request_id.is_none() && self.checks.is_empty() && self.notes.is_empty()
            }
            S::Checking | S::Unknown => {
                self.request_id.is_some() && self.checks.is_empty() && self.notes.is_empty()
            }
            S::Conflict => self.checks.is_empty() && self.notes.is_empty(),
            S::Stale => self.request_id.is_some() && self.notes.is_empty(),
            S::Failed => self.request_id.is_some() && self.checks.iter().any(|r| !r.passed),
            S::Verified | S::Accepted => {
                self.request_id.is_some()
                    && (self.state != S::Accepted || self.notes.is_empty())
                    && self.checks.len() == 3
                    && self.checks.iter().all(|r| r.passed)
            }
        }
    }
}
