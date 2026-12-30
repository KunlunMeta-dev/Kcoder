//! Bounded local search scans and result projection.

#[path = "glob.rs"]
pub mod glob;
#[path = "grep.rs"]
pub mod grep;

pub const VCS_DIRECTORIES_TO_EXCLUDE: &[&str] = &[".git", ".svn", ".hg", ".bzr", ".jj", ".sl"];
pub const GENERATED_DIRECTORIES_TO_EXCLUDE: &[&str] = &[
    "target",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    "dist",
    "build",
    "out",
];

// Exclude only KCoder-owned runtime paths. Project settings, specs, plugins,
// skills and unrelated directories named "sessions" remain discoverable.
const RUNTIME_DIRECTORIES: &[&str] = &[
    "sessions",
    "projects",
    "worktrees",
    "tool-results",
    "attachments",
    "tool-repair-examples",
];
const RUNTIME_FILES: &[&str] = &[
    ".gitignore",
    "settings.json.lock",
    "settings.local.json.lock",
    "credentials.json",
    "credentials.json.lock",
    ".provider-transaction",
    ".provider-transaction.lock",
    ".provider-transaction.json",
    ".provider-transaction.json.lock",
    "store.lock",
];

pub fn is_runtime_entry(path: &std::path::Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    if parent.ends_with(".kcoder/skills")
        && path
            .file_name()
            .and_then(|v| v.to_str())
            .is_some_and(|name| {
                matches!(name, ".commits.jsonl" | ".usage.json.lock" | "skills.lock")
            })
    {
        return true;
    }
    if parent.file_name() != Some(std::ffi::OsStr::new(".kcoder")) {
        return false;
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| RUNTIME_DIRECTORIES.contains(&name) || RUNTIME_FILES.contains(&name))
}

pub fn runtime_exclusion_globs(base: &std::path::Path) -> Vec<String> {
    // Explicitly targeting a runtime directory is a deliberate inspection.
    if base.ancestors().any(is_runtime_entry) {
        return Vec::new();
    }
    [
        "!**/.env",
        "!**/.kcoder/skills/.commits.jsonl",
        "!**/.kcoder/skills/.usage.json.lock",
        "!**/.kcoder/skills/skills.lock",
    ]
    .into_iter()
    .map(String::from)
    .chain(
        RUNTIME_DIRECTORIES
            .iter()
            .flat_map(|name| {
                [
                    format!("!**/.kcoder/{name}"),
                    format!("!**/.kcoder/{name}/**"),
                ]
            })
            .chain(
                RUNTIME_FILES
                    .iter()
                    .map(|name| format!("!**/.kcoder/{name}")),
            ),
    )
    .collect()
}

fn filtered_walk(base: &std::path::Path, skip_generated: bool) -> ignore::Walk {
    ignore::WalkBuilder::new(base)
        .hidden(false)
        .git_global(false)
        .parents(false)
        .follow_links(false)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            if is_runtime_entry(entry.path()) || entry.file_name() == ".env" {
                return false;
            }
            if !entry.file_type().is_some_and(|kind| kind.is_dir()) {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            !(VCS_DIRECTORIES_TO_EXCLUDE.contains(&name.as_ref())
                || skip_generated && GENERATED_DIRECTORIES_TO_EXCLUDE.contains(&name.as_ref()))
        })
        .build()
}

fn include_entry(entry: &walkdir::DirEntry, skip_generated: bool) -> bool {
    if entry.depth() == 0 {
        return true;
    }
    if is_runtime_entry(entry.path()) {
        return false;
    }
    if !entry.file_type().is_dir() {
        return true;
    }
    let Some(name) = entry.file_name().to_str() else {
        return true;
    };
    !(VCS_DIRECTORIES_TO_EXCLUDE.contains(&name)
        || skip_generated && GENERATED_DIRECTORIES_TO_EXCLUDE.contains(&name))
}
