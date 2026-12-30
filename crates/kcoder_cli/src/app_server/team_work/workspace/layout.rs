//! Explicit workspace planning and isolated checkout review.
use super::*;
use kcoder_app_protocol::team_work::{TeamWorkspaceLayout as Layout, TeamWorkspaceMode as Mode};
use kcoder_workspace_resources::{git::run_git_command, managed_worktrees::worktree_request};
use std::path::{Path, PathBuf};
mod merge;

pub(in crate::app_server) struct Directory {
    pub path: PathBuf,
    pub read_only: bool,
    pub _lease: Option<std::fs::File>,
}
fn id(run: &WorkspaceRun, node: &str) -> String {
    format!(
        "member-{}-{}",
        run.run_id,
        &hex_sha256(node.as_bytes())[..16]
    )
}
fn branch(run: &WorkspaceRun, node: &str) -> String {
    format!("kcoder/{}", id(run, node))
}
fn identity(path: &Path) -> Result<String> {
    let handle = kcoder_config::PrivateDirectory::open_existing(path)?;
    Ok(hex_sha256(&serde_json::to_vec(
        &handle.portable_directory_handle_identity()?,
    )?))
}
async fn git(path: &Path, args: &[&str]) -> Result<String> {
    let result = run_git_command(path, args, 512 * 1024, Duration::from_secs(15)).await?;
    ensure!(result.success, "team_git_unavailable");
    Ok(result
        .stdout
        .as_str()
        .context("team_git_unavailable")?
        .to_string())
}
async fn tip(path: &Path) -> Result<String> {
    let top = git(path, &["rev-parse", "--show-toplevel"]).await?;
    ensure!(
        dunce::canonicalize(top.trim_end())? == dunce::canonicalize(path)?,
        "team_layout_invalid"
    );
    let head = git(path, &["rev-parse", "--verify", "HEAD"])
        .await?
        .trim()
        .to_owned();
    ensure!(
        kcoder_workspace_resources::managed_worktrees::valid_git_object_id(&head),
        "team_layout_invalid"
    );
    Ok(head)
}
async fn dirty(path: &Path) -> Result<bool> {
    Ok(!git(
        path,
        &["status", "--porcelain=v1", "--untracked-files=normal"],
    )
    .await?
    .is_empty())
}

pub(super) async fn preview(
    host: &Host,
    g: &wire::TeamGraph,
) -> Result<wire::TeamWorkspacePreview> {
    let path = host.engine.state.cwd();
    let head = tip(&path).await.ok();
    Ok(wire::TeamWorkspacePreview {
        graph_id: g.graph_id.clone(),
        graph_revision: g.graph_revision,
        git: head.is_some(),
        dirty: head.is_some() && dirty(&path).await.unwrap_or(true),
        path_too_long: if cfg!(windows) && head.is_some() {
            use kcoder_workspace_resources::managed_worktrees::{
                managed_worktree_target_path, windows_add_argument,
            };
            let store = client_worktree_store(&host.engine);
            let _guard = store.lock()?;
            let registry = store.load()?;
            let source = dunce::canonicalize(&path)?;
            let name = source
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("repository");
            // Use the exact byte width of a not-yet-allocated member id.
            let target = managed_worktree_target_path(
                registry.resolved_worktree_root(),
                &format!("member-{}-{}", "0".repeat(32), "0".repeat(16)),
                name,
            )?;
            Some(windows_add_argument(&source, &target).is_err())
        } else {
            None
        },
        base_commit: head,
    })
}

fn protected(root: &Path, m: &wire::TeamWorkspaceAccess) -> Result<PathBuf> {
    let canonical = dunce::canonicalize(root)?;
    let mut path = canonical.clone();
    let mut dir = kcoder_config::PrivateDirectory::open_existing(&path)?;
    if let Some(s) = &m.directory {
        for part in s.split('/') {
            ensure!(
                kcoder_workspace_resources::workspace_io::validate_name(part).is_ok(),
                "team_layout_invalid"
            );
            dir = dir
                .open_entry_handle(std::ffi::OsStr::new(part))?
                .open_child_directory()?;
            path.push(part);
        }
    }
    ensure!(
        path == dunce::canonicalize(&path)?
            && dir.portable_directory_handle_identity()?
                == kcoder_config::PrivateDirectory::open_existing(&path)?
                    .portable_directory_handle_identity()?,
        "team_checkout_changed"
    );
    Ok(path)
}

pub(super) async fn validate(h: &Host, graph: &wire::TeamGraph, layout: &Layout) -> Result<()> {
    ensure!(
        h.engine.folder_trusted() && layout.valid(&graph.nodes),
        "team_layout_invalid"
    );
    match layout.mode {
        Mode::Protected => {
            let mut roots = BTreeMap::new();
            for access in &layout.members {
                let path = protected(&h.engine.state.cwd(), access)?;
                h.engine.team_checkout_view(&path, access.read_only)?;
                if let Some(old) = roots.insert(identity(&path)?, path.clone()) {
                    ensure!(old == path, "team_layout_conflict");
                }
            }
        }
        Mode::Worktree => {
            let p = preview(h, graph).await?;
            ensure!(
                p.git && p.base_commit == layout.base_commit,
                "team_checkout_changed"
            );
            ensure!(p.path_too_long != Some(true), "team_worktree_path_too_long");
            ensure!(!p.dirty, "team_dirty_workspace");
        }
    }
    Ok(())
}

fn resolve(
    engine: &QueryEngine,
    layout: &Layout,
    run: &WorkspaceRun,
    node: &str,
) -> Result<Directory> {
    let access = layout.member(node).context("team_layout_invalid")?;
    let root = engine.state.cwd();
    let (path, lease) = match layout.mode {
        Mode::Protected => (protected(&root, access)?, None),
        Mode::Worktree => {
            let store = client_worktree_store(engine);
            let _lock = store.lock()?;
            let records = store.load()?;
            let key = id(run, node);
            let mut matches = records.records.values().filter(|r| r.worktree_id == key);
            let row = matches.next().context("team_checkout_changed")?;
            ensure!(
                matches.next().is_none()
                    && row.state == "active"
                    && row.source_path.as_deref().map(Path::new)
                        == Some(dunce::canonicalize(&root)?.as_path())
                    && row.base_commit == layout.base_commit,
                "team_checkout_changed"
            );
            let path = PathBuf::from(&row.path);
            ensure!(path == dunce::canonicalize(&path)?, "team_checkout_changed");
            let file = store.open_workspace_runtime_lease(&path)?;
            file.try_lock_shared()?;
            (path, Some(file))
        }
    };
    Ok(Directory {
        path,
        read_only: access.read_only,
        _lease: lease,
    })
}

pub(in crate::app_server) fn directory(
    engine: &QueryEngine,
    run: &WorkspaceRun,
    node: &str,
) -> Result<Option<Directory>> {
    let Some(layout) = &run.layout else {
        return Ok(None);
    };
    let selected = resolve(engine, layout, run, node)?;
    ensure!(
        run.directories.get(node) == Some(&identity(&selected.path)?),
        "team_checkout_changed"
    );
    Ok(Some(selected))
}
pub(super) async fn allocate(h: &Host, run: &WorkspaceRun, node: &str) -> Result<Option<String>> {
    let Some(layout) = &run.layout else {
        return Ok(None);
    };
    h.scope.verify()?;
    if layout.mode == Mode::Worktree && !run.directories.contains_key(node) {
        let path = h.engine.state.cwd();
        ensure!(
            layout.base_commit.as_ref() == Some(&tip(&path).await?),
            "team_checkout_changed"
        );
        worktree_request(&client_worktree_store(&h.engine),&client_workspace_store(&h.engine),&path,
            "runtime.worktrees.prepare",&json!({"sourcePath":path,"worktreeId":id(run,node),"branch":branch(run,node),"ref":layout.base_commit,"permanent":true})).await?;
    }
    let selected = resolve(&h.engine, layout, run, node)?;
    if layout.mode == Mode::Worktree {
        ensure!(
            git(&selected.path, &["branch", "--show-current"])
                .await?
                .trim()
                == branch(run, node),
            "team_checkout_changed"
        );
    }
    h.engine
        .team_checkout_view(&selected.path, selected.read_only)?;
    let key = identity(&selected.path)?;
    ensure!(
        run.directories
            .get(node)
            .is_none_or(|expected| expected == &key),
        "team_checkout_changed"
    );
    Ok(Some(key))
}

pub(super) use merge::{candidate, review};
