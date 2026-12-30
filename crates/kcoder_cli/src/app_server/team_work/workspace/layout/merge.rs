//! Explicit review of one member. Never commit, stage, or clean up user files.
use super::*;
use kcoder_state::continuous_work::WorkspaceImport;
use kcoder_workspace_resources::{
    git::{run_git_command_with_index, run_git_command_with_stdin},
    managed_worktrees::GitWriteLease,
};

async fn indexed(path: &Path, index: &Path, args: &[&str]) -> Result<String> {
    let reply =
        run_git_command_with_index(path, args, index, 384 * 1024, Duration::from_secs(20)).await?;
    ensure!(reply.success, "team_merge_changed");
    let text = reply.stdout.as_str().context("team_merge_changed")?;
    ensure!(
        !text.contains(char::REPLACEMENT_CHARACTER),
        "team_merge_changed"
    );
    Ok(text.to_string())
}

async fn snapshot(path: &Path, base: &str) -> Result<(Vec<String>, String)> {
    let scratch = kcoder_config::create_private_temp_dir("team-compare")?;
    let index = scratch.path().join("review.index");
    indexed(path, &index, &["read-tree", "HEAD"]).await?;
    // Intent-to-add lets a private index compare new files without
    // persisting their contents as new Git objects during a preview.
    indexed(path, &index, &["add", "--intent-to-add", "-A", "--", "."]).await?;
    let names = indexed(
        path,
        &index,
        &[
            "diff",
            "--ita-invisible-in-index",
            "--no-ext-diff",
            "--no-renames",
            "--name-only",
            "-z",
            base,
            "--",
        ],
    )
    .await?;
    let mut files = Vec::new();
    for name in names.split_terminator('\0') {
        ensure!(
            files.len() < 128
                && !name.is_empty()
                && name.len() <= 1024
                && !name.chars().any(char::is_control)
                && !name.contains([':', '\\'])
                && name.split('/').all(
                    |p| kcoder_workspace_resources::workspace_io::validate_name(p).is_ok()
                        && !p.eq_ignore_ascii_case(".git")
                ),
            "team_merge_changed"
        );
        files.push(name.to_owned());
    }
    let patch = indexed(
        path,
        &index,
        &[
            "-c",
            "core.quotepath=false",
            "diff",
            "--ita-invisible-in-index",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--full-index",
            base,
            "--",
        ],
    )
    .await?;
    ensure!(
        patch.lines().all(|line| !line.starts_with("Binary files ")
            && !line.starts_with("GIT binary patch")
            && !line.starts_with("new file mode 120000")
            && !line.starts_with("new file mode 160000")
            && !line.starts_with("new mode 120000")
            && !line.starts_with("new mode 160000")),
        "team_merge_changed"
    );
    Ok((files, patch))
}

async fn apply_patch(root: &Path, patch: &str, check: bool) -> Result<bool> {
    let args: &[&str] = if check {
        &["apply", "--check", "--whitespace=nowarn", "-"]
    } else {
        &["apply", "--whitespace=nowarn", "-"]
    };
    let result =
        run_git_command_with_stdin(root, args, patch, 32768, Duration::from_secs(30)).await?;
    Ok(result.success)
}

async fn untouched(root: &Path, files: &[String]) -> Result<bool> {
    let mut args = vec![
        "--literal-pathspecs",
        "status",
        "--porcelain=v1",
        "-z",
        "--ignored=matching",
        "--untracked-files=all",
        "--",
    ];
    args.extend(files.iter().map(String::as_str));
    Ok(git(root, &args).await?.is_empty())
}

async fn effect(root: &Path, files: &[String]) -> Result<String> {
    let root = root.to_owned();
    let files = files.to_vec();
    tokio::task::spawn_blocking(move || {
        let mut hashes = Vec::new();
        for file in &files {
            let hash = match deliverable::git_effect(&root, file) {
                Ok(value) => Some(value),
                Err(error) if error.to_string() == "team_file_missing" => None,
                Err(error) => return Err(error),
            };
            hashes.push((file, hash));
        }
        Ok(hex_sha256(&serde_json::to_vec(&hashes)?))
    })
    .await?
}

fn revision(base: &str, head: &str, patch: &str, effect: &str) -> Result<String> {
    Ok(hex_sha256(&serde_json::to_vec(&(
        base, head, patch, effect,
    ))?))
}

pub(in crate::app_server::team_work::workspace) async fn candidate(
    host: &Host,
    run: &WorkspaceRun,
    node: &str,
) -> Result<String> {
    let base = run
        .layout
        .as_ref()
        .and_then(|policy| policy.base_commit.as_deref())
        .context("team_layout_invalid")?;
    let dir = directory(&host.engine, run, node)?.context("team_checkout_changed")?;
    let head = tip(&dir.path).await?;
    let (files, patch) = snapshot(&dir.path, base).await?;
    let hash = effect(&dir.path, &files).await?;
    revision(base, &head, &patch, &hash)
}

async fn delivered(path: &Path, run: &WorkspaceRun, node: &str, proof: &str) -> Result<bool> {
    let Some(item) = run.verification.get(node) else {
        return Ok(true);
    };
    if item.status != Check::Verified || run.verified_checkouts.get(node).is_none_or(|v| v != proof)
    {
        return Ok(false);
    }
    if let Some(file) = &item.rule.file {
        let file = file.replace('\\', "/");
        let path = path.to_owned();
        let hash = tokio::task::spawn_blocking(move || deliverable::verify(&path, &file)).await?;
        return Ok(hash.is_ok_and(|h| item.digest.as_ref() == Some(&h)));
    }
    Ok(true)
}

pub(in crate::app_server::team_work::workspace) async fn review(
    host: Arc<Host>,
    graph: wire::TeamGraph,
    run: WorkspaceRun,
    params: Value,
    method: &str,
) -> Result<Value> {
    let apply = method == "team/run/apply";
    let reconcile = method == "team/run/reconcile";
    let (node, expected) = if apply || reconcile {
        let q: wire::TeamWorkspaceApply = serde_json::from_value(params)?;
        ensure!(
            q.confirmed
                && valid_id(&q.request_id)
                && q.run_id == run.run_id
                && q.graph_revision == graph.graph_revision
                && q.digest.len() == 64,
            "team_merge_changed"
        );
        (q.node_id, Some((q.request_id, q.digest)))
    } else {
        let q: wire::TeamWorkspaceInspect = serde_json::from_value(params)?;
        ensure!(
            q.run_id == run.run_id && q.graph_revision == graph.graph_revision,
            "stale_revision"
        );
        (q.node_id, None)
    };
    let layout = run.layout.as_ref().context("team_layout_invalid")?;
    let base = layout
        .base_commit
        .as_deref()
        .context("team_layout_invalid")?;
    ensure!(
        host.engine.folder_trusted()
            && layout.mode == Mode::Worktree
            && run.settled()
            && run.members.contains_key(&node),
        "team_project_active"
    );
    let root = host.engine.state.cwd();
    let name = branch(&run, &node);
    let _ownership = host
        .store
        .team_lock(&graph.graph_id)?
        .context("team_project_active")?;
    let previous = host
        .store
        .team_import_read(&host.root, &host.thread, &graph.graph_id, &node)?;
    let _writer = if reconcile || (apply && previous.is_none()) {
        Some(GitWriteLease::acquire(&root, None).await?)
    } else {
        None
    };
    // A missing or unreadable checkout cannot authorize an import. An
    // interrupted import still needs an explicit, non-writing close path.
    let observation: Result<_> = async {
        let checkout = directory(&host.engine, &run, &node)?.context("team_checkout_changed")?;
        let path = &checkout.path;
        let current = tip(&root).await?;
        let head = tip(path).await?;
        ensure!(
            git(path, &["branch", "--show-current"]).await?.trim() == name,
            "team_checkout_changed"
        );
        let (files, patch) = snapshot(path, base).await?;
        let contents = effect(path, &files).await?;
        Ok((checkout, current, head, files, patch, contents))
    }
    .await;
    let (checkout, current, head, files, patch, contents) = match observation {
        Ok(value) => value,
        Err(error) => {
            let Some(old) = previous
                .as_ref()
                .filter(|old| !apply && old.run_id == run.run_id && old.node_id == node)
            else {
                return Err(error);
            };
            // Bind manual review to the absence of evidence, not the
            // original preview. A previously sent approval cannot close it.
            let digest = hex_sha256(&serde_json::to_vec(&(
                "unavailable",
                &old.digest,
                graph.graph_revision,
            ))?);
            let mut state = if old.applied {
                "previous"
            } else if old.closed.is_some() {
                "closed"
            } else {
                "unconfirmed"
            };
            if let Some((request_id, expected)) = expected {
                ensure!(
                    reconcile && !restricted() && !old.applied && expected == digest,
                    "team_merge_changed"
                );
                host.scope.verify()?;
                _writer
                    .as_ref()
                    .context("team_project_active")?
                    .verify()
                    .await?;
                host.store.team_close_import(
                    &host.root,
                    &host.thread,
                    &graph.graph_id,
                    &request_id,
                    old,
                    old.closed.as_deref().unwrap_or("manual"),
                )?;
                state = "closed";
            }
            host.scope.verify()?;
            return Ok(serde_json::to_value(wire::TeamWorkspaceChanges {
                graph_id: graph.graph_id,
                graph_revision: graph.graph_revision,
                run_id: run.run_id,
                node_id: node,
                path: String::new(),
                branch: name,
                base_commit: base.into(),
                head: String::new(),
                files: vec![],
                patch: String::new(),
                digest,
                state: state.into(),
                applied_by: None,
            })?);
        }
    };
    let path = &checkout.path;
    let proof = revision(base, &head, &patch, &contents)?;
    let digest = hex_sha256(&serde_json::to_vec(&(
        &run.run_id,
        &node,
        &graph.graph_revision,
        base,
        &current,
        &head,
        &name,
        &files,
        &patch,
        &contents,
    ))?);
    let mut state = if let Some(old) = &previous {
        if old.applied {
            if old.digest == digest {
                "applied"
            } else {
                "previous"
            }
        } else if old.closed.is_some() {
            "closed"
        } else if old.digest == digest
            && effect(&root, &files).await.ok().as_ref() == Some(&old.effect)
        {
            "matches"
        } else if old.digest == digest && untouched(&root, &files).await? {
            "unchanged"
        } else {
            "unconfirmed"
        }
    } else if !run.accepted(&node) || checkout.read_only {
        "blocked"
    } else if base != current || !delivered(path, &run, &node, &proof).await? {
        "stale"
    } else if patch.is_empty() {
        "empty"
    } else if untouched(&root, &files).await? && apply_patch(&root, &patch, true).await? {
        "ready"
    } else {
        "conflict"
    };
    if let Some((request_id, expected)) = expected {
        ensure!(expected == digest, "team_merge_changed");
        if reconcile {
            ensure!(!restricted(), "team_independent_review_required");
            let old = previous.as_ref().context("team_merge_changed")?;
            let outcome = match state {
                "matches" => "matched",
                "unchanged" => "unchanged",
                "unconfirmed" => "manual",
                "closed" => old.closed.as_deref().context("team_merge_changed")?,
                _ => bail!("team_merge_changed"),
            };
            _writer
                .as_ref()
                .context("team_project_active")?
                .verify()
                .await?;
            host.scope.verify()?;
            host.store.team_close_import(
                &host.root,
                &host.thread,
                &graph.graph_id,
                &request_id,
                old,
                outcome,
            )?;
            state = "closed";
        } else if let Some(old) = previous {
            ensure!(
                old.request_id == request_id && old.digest == expected,
                "request_conflict"
            );
        } else {
            ensure!(state == "ready" && !restricted(), "team_merge_changed");
            host.scope.verify()?;
            let writer = _writer.as_ref().context("team_project_active")?;
            writer.verify().await?;
            ensure!(
                tip(&root).await? == current
                    && tip(path).await? == head
                    && untouched(&root, &files).await?
                    && snapshot(path, base).await?.1 == patch
                    && effect(path, &files).await? == contents
                    && delivered(path, &run, &node, &proof).await?,
                "team_merge_changed"
            );
            let mut op = WorkspaceImport {
                request_id,
                digest: digest.clone(),
                run_id: run.run_id.clone(),
                node_id: node.clone(),
                revision: graph.graph_revision,
                applied: false,
                closed: None,
                effect: contents.clone(),
            };
            ensure!(
                host.store
                    .team_publish_import(&host.root, &host.thread, &graph.graph_id, &op)?,
                "team_merge_changed"
            );
            writer.verify().await?;
            ensure!(
                apply_patch(&root, &patch, false).await?,
                "team_import_unconfirmed"
            );
            ensure!(
                effect(&root, &files).await? == op.effect,
                "team_import_unconfirmed"
            );
            op.applied = true;
            host.store
                .team_publish_import(&host.root, &host.thread, &graph.graph_id, &op)?;
            state = "applied";
        }
    }
    host.scope.verify()?;
    Ok(serde_json::to_value(wire::TeamWorkspaceChanges {
        graph_id: graph.graph_id,
        graph_revision: graph.graph_revision,
        run_id: run.run_id,
        node_id: node,
        path: path.to_str().context("team_layout_invalid")?.to_string(),
        branch: name,
        base_commit: base.into(),
        head,
        files,
        patch,
        digest,
        state: state.to_owned(),
        applied_by: (state == "applied").then(|| host.root.scope.account_id.clone()),
    })?)
}
