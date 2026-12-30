//! A retained integration belongs to the independent project thread in a
//! managed checkout. The primary checkout and the two sources never move.
use super::*;
use team_verify::{PreparedRetention, RetentionSpec};
use wire::TeamIntegrationRetention as Retention;

fn spec(c: &Candidate) -> RetentionSpec {
    RetentionSpec {
        names: [
            c.base.clone(),
            c.parts[0].branch.clone(),
            c.parts[1].branch.clone(),
        ],
        commits: [
            c.base_commit.clone(),
            c.parts[0].commit.clone(),
            c.parts[1].commit.clone(),
        ],
        candidate: c.id.clone(),
        tree: c.tree.clone(),
        test: c.test.clone(),
    }
}

fn permitted() -> bool {
    enabled() && std::env::var_os("KCODER_TEAM_RETAIN_PILOT").is_some_and(|v| v == "1")
}

async fn observe(
    host: &Host,
    graph: &wire::TeamGraph,
    c: &Candidate,
) -> Result<(Retention, String)> {
    ensure!(
        permitted()
            && graph.state == G::Completed
            && c.state == Stage::Accepted
            && c.base.starts_with("kcoder/integration/")
            && graph.thread_id == host.thread
            && graph
                .nodes
                .iter()
                .all(|n| n.source_thread_id != host.thread)
            && std::env::var("KCODER_TEAM_VERIFY_TEST")? == c.test,
        "team_retention_unavailable"
    );
    let root = dunce::canonicalize(host.engine.state.cwd())?;
    let source = spec(c).primary_checkout(&root).await?;
    let settings = host
        .engine
        .settings_persistence_path()
        .context("team_retention_unavailable")?;
    let profile = settings.parent().context("team_retention_unavailable")?;
    ensure!(
        host.engine.durable_client_storage_root().is_some(),
        "team_retention_unavailable"
    );
    let key = root.to_str().context("team_retention_unavailable")?;
    let mut record = None;
    for location in kcoder_config::Settings::project_data_dirs_for_read_at(profile, &source)? {
        if !location.try_exists()? {
            continue;
        }
        ensure!(
            dunce::canonicalize(&location)? == location,
            "team_retention_unavailable"
        );
        let store=kcoder_workspace_resources::managed_worktrees::ClientWorktreeStore::from_client_storage_root(
            location.join("client-sessions"), true);
        if let Some(item) = store.load()?.records.remove(key) {
            ensure!(record.is_none(), "team_retention_ambiguous");
            record = Some(item);
        }
    }
    let found = record.context("team_retention_unavailable")?;
    ensure!(
        found.state == "active"
            && found.comparison.is_none()
            && !found.lease_key.is_empty()
            && found.base_commit.as_ref() == Some(&c.base_commit)
            && Path::new(&found.path) == root
            && valid_id(&found.worktree_id)
            && found.worktree_id != "workspace"
            && c.parts
                .iter()
                .all(|p| p.source.worktree_id != found.worktree_id),
        "team_retention_unavailable"
    );
    ensure!(
        found.source_path.as_deref().map(Path::new) == Some(source.as_path()),
        "team_retention_unavailable"
    );
    let main = team_verify::inspect_checkout(&source, &source, "original").await?;
    let target = team_verify::inspect_checkout(&source, &root, &found.lease_key).await?;
    ensure!(
        main.head == c.base_commit
            && main.branch != "HEAD"
            && main.branch != c.base
            && target.branch == c.base
            && !target.dirty,
        "team_integration_stale"
    );
    let mut inputs = Vec::new();
    for part in &c.parts {
        let selected = site::choose(host, &site_ref(graph, &part.source))?;
        let actual =
            team_verify::inspect_checkout(&root, &selected.path, &selected.binding).await?;
        ensure!(
            selected.baseline.as_ref() == Some(&c.base_commit)
                && !actual.dirty
                && actual.head == part.commit
                && actual.branch == part.branch,
            "team_integration_stale"
        );
        inputs.push((selected.revision, actual.identity, actual.token));
    }
    let node = PathBuf::from(
        std::env::var_os("KCODER_TEAM_VERIFY_NODE").context("team_retention_unavailable")?,
    );
    let runner = spec(c).runner_identity(&root, &node)?;
    let token = hex_sha256(&serde_json::to_vec(&(
        "team-retain-v1",
        &host.root,
        &host.thread,
        &graph.graph_id,
        &c.id,
        &c.approval_id,
        &found.worktree_id,
        found.revision,
        &target.identity,
        &main.identity,
        &main.branch,
        &c.base,
        &inputs,
        runner,
    ))?);
    host.scope.verify()?;
    Ok((
        Retention {
            state: "ready".into(),
            thread_id: host.thread.clone(),
            worktree_id: found.worktree_id.clone(),
            candidate_id: c.id.clone(),
            base: main.branch,
            branch: target.branch,
            request_id: None,
            commit: None,
            token,
        },
        target.head,
    ))
}

pub(super) async fn project(
    host: &Host,
    graph: &wire::TeamGraph,
    c: &Candidate,
) -> Result<Option<Retention>> {
    if graph.state != G::Completed
        || c.state != Stage::Accepted
        || !c.base.starts_with("kcoder/integration/")
    {
        return Ok(None);
    }
    let saved = host.store.team_retention(&host.root, graph)?;
    let seen = observe(host, graph, c).await;
    let Some(mut intent) = saved else {
        return Ok(seen
            .ok()
            .and_then(|(offer, head)| (head == c.base_commit).then_some(offer)));
    };
    let Ok((seen, head)) = seen else {
        intent.state = "stale".into();
        return Ok(Some(intent));
    };
    if seen.token != intent.token {
        intent.state = "stale".into();
    } else if intent.commit.as_ref() == Some(&head) {
        intent.state = if spec(c)
            .verify_kept(&host.engine.state.cwd(), &head)
            .await
            .is_ok()
        {
            "stored"
        } else {
            "stale"
        }
        .into();
    } else if head != c.base_commit {
        intent.state = "stale".into();
    }
    Ok(Some(intent))
}

pub(super) async fn prepare(
    host: &Host,
    graph: &wire::TeamGraph,
    c: &Candidate,
    change: &mut Change,
) -> Result<Option<PreparedRetention>> {
    let Action::Retain {
        candidate,
        check,
        approval,
        token,
        binding,
    } = &mut change.action
    else {
        return Ok(None);
    };
    ensure!(
        &c.id == candidate
            && c.request_id.as_ref() == Some(check)
            && c.approval_id.as_ref() == Some(approval)
            && host.store.team_retention(&host.root, graph)?.is_none(),
        "team_integration_stale"
    );
    let (mut intent, head) = observe(host, graph, c).await?;
    ensure!(
        intent.token == *token && c.base_commit == head,
        "team_integration_stale"
    );
    let plan = spec(c).prepare(&host.engine.state.cwd()).await?;
    ensure!(
        observe(host, graph, c).await? == (intent.clone(), head),
        "team_integration_stale"
    );
    intent.state = "unknown".into();
    intent.request_id = Some(change.request.clone());
    intent.commit = Some(plan.commit().to_owned());
    *binding = Some(Box::new(intent));
    Ok(Some(plan))
}

pub(super) async fn write(
    plan: PreparedRetention,
    host: &Host,
    graph: &wire::TeamGraph,
    c: &Candidate,
    owner: &continuous_work_mutation::ResidentTarget,
) -> Result<()> {
    let saved = host
        .store
        .team_retention(&host.root, graph)?
        .context("team_retention_unavailable")?;
    let (seen, head) = observe(host, graph, c).await?;
    ensure!(
        seen.token == saved.token
            && c.base_commit == head
            && saved.commit.as_deref() == Some(plan.commit()),
        "team_integration_stale"
    );
    plan.write(|| {
        verify_owner(owner, &host.thread)?;
        host.scope.verify()?;
        ensure!(
            permitted()
                && pilot(&host.engine)
                && host.read(&graph.graph_id)?.0 == *graph
                && host.store.team_retention(&host.root, graph)?.as_ref() == Some(&saved),
            "team_integration_stale"
        );
        Ok(())
    })
    .await
}
