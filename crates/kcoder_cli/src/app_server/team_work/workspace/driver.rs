//! Keep the driver asynchronous. Only the connection owner may admit a turn,
//! and it rechecks the durable decision at the head of its private queue.
use super::*;

struct Driver {
    host: Arc<Host>,
    graph: Arc<wire::TeamGraph>,
    queue: team_queue::Sender,
    events: Option<mpsc::Sender<Value>>,
    interrupted: BTreeSet<(String, String)>,
    unavailable: BTreeSet<String>,
    busy_counts: BTreeMap<String, usize>,
}

fn active(m: &WorkspaceMember) -> bool {
    matches!(m.state.as_str(), "submitting" | "running" | "unknown")
}
fn candidates<'a>(
    graph: &'a wire::TeamGraph,
    run: &WorkspaceRun,
    unavailable: &BTreeSet<String>,
) -> Vec<&'a wire::TeamNode> {
    if run.state != "running"
        || run.confirmation_required()
        || (run.strict && run.verification.values().any(|c| c.status.recheckable()))
        || run.members.values().any(|m| m.state == "unknown")
    {
        return vec![];
    }
    let mut nodes: Vec<_> = graph
        .nodes
        .iter()
        .filter(|n| !unavailable.contains(&n.node_id) && ready(n, run))
        .collect();
    nodes.sort_by_key(|n| std::cmp::Reverse(n.priority.unwrap_or_default()));
    let free = 4usize.saturating_sub(run.members.values().filter(|m| active(m)).count());
    if let Some(layout) = &run.layout {
        let mut held: Vec<String> = run
            .members
            .iter()
            .filter(|(_, m)| active(m))
            .map(|(k, _)| k.clone())
            .collect();
        nodes.retain(|node| {
            if held.iter().any(|key| layout.conflicts(key, &node.node_id)) {
                return false;
            }
            held.push(node.node_id.clone());
            true
        });
    }
    nodes.truncate(free);
    nodes
}
fn authorized(host: &Host, graph: &wire::TeamGraph, run: &str, expected: &str) -> Result<()> {
    host.scope.verify()?;
    let current = host
        .store
        .team_workspace_read(&host.root, &host.thread, &graph.graph_id)?
        .context("team_run_missing")?;
    ensure!(
        current.run_id == run
            && current.state == expected
            && current.graph_revision <= graph.graph_revision
            && (expected == "stopping" || !restricted()),
        "team_control_changed"
    );
    Ok(())
}
impl Driver {
    fn read(&self) -> Result<WorkspaceRun> {
        let h = &self.host;
        h.scope.verify()?;
        h.store
            .team_workspace_read(&h.root, &h.thread, &self.graph.graph_id)?
            .context("team_run_missing")
    }
    fn publish(&self, old: &WorkspaceRun, next: &WorkspaceRun) -> Result<()> {
        let h = &self.host;
        ensure!(
            h.store
                .team_workspace_publish(&h.root, &h.thread, &self.graph.graph_id, old, next)?,
            "team_control_changed"
        );
        if next != old {
            changed(self.events.as_ref(), &self.graph)
        }
        Ok(())
    }
    async fn call(&self, run: &WorkspaceRun, method: &'static str, params: Value) -> Result<Value> {
        let host = self.host.clone();
        let graph = self.graph.clone();
        let id = run.run_id.clone();
        let expected = if method == "turn/interrupt" {
            "stopping"
        } else {
            "running"
        };
        self.queue
            .call_if(method, params, move || {
                authorized(&host, &graph, &id, expected)
            })
            .await
    }
    async fn receipt(
        &self,
        thread: &str,
        prior: Option<&WorkspaceMember>,
    ) -> Result<WorkspaceMember> {
        let v = self
            .queue
            .call("turn/receipt/read", receipt_params(&self.graph, thread))
            .await?;
        let r = v.get("receipt").context("team_receipt_invalid")?;
        let old = prior.and_then(|p| p.turn_id.clone());
        if r.is_null() {
            let sent = prior.is_some_and(|m| {
                !matches!(
                    m.state.as_str(),
                    "ready" | "expert" | "unavailable" | "busy"
                )
            });
            return Ok(WorkspaceMember {
                thread_id: thread.into(),
                turn_id: old,
                state: if sent { "unknown" } else { "ready" }.into(),
            });
        }
        let turn = r["turnId"]
            .as_str()
            .filter(|t| valid_id(t))
            .context("team_receipt_invalid")?;
        let state = r["status"].as_str().context("team_receipt_invalid")?;
        ensure!(
            r["threadId"] == thread
                && old.as_deref().is_none_or(|id| id == turn)
                && matches!(
                    state,
                    "running" | "completed" | "failed" | "interrupted" | "unknown"
                ),
            "team_receipt_changed"
        );
        Ok(WorkspaceMember {
            thread_id: thread.into(),
            turn_id: Some(turn.into()),
            state: state.into(),
        })
    }
    async fn reconcile(&self, run: &WorkspaceRun, initial: bool) -> Result<WorkspaceRun> {
        let mut next = run.clone();
        for n in &self.graph.nodes {
            let old = run.members.get(&n.node_id);
            let t = match old {
                Some(m) if active(m) => m.thread_id.clone(),
                Some(_) => continue,
                None if initial => match existing(&self.host, &self.graph, n)? {
                    Some(t) => t,
                    None => continue,
                },
                None => continue,
            };
            let row = self.receipt(&t, old).await?;
            // Do not represent a pending, unallocated dependency as a peer.
            if row.state != "ready" || old.is_some() {
                next.members.insert(n.node_id.clone(), row);
            }
        }
        self.publish(run, &next)?;
        Ok(next)
    }
    async fn verify(
        &self,
        run: &WorkspaceRun,
        consumers: &[String],
        stamps: &mut BTreeMap<String, String>,
    ) -> Result<WorkspaceRun> {
        let mut next = run.clone();
        for (node, check) in &run.verification {
            let Some(member) = run.members.get(node) else {
                continue;
            };
            let first = check.status == Check::Pending && consumers.is_empty();
            let handoff = check.status == Check::Verified
                && (check.rule.file.is_some() || run.verified_checkouts.contains_key(node))
                && consumers.contains(node);
            if member.state != "completed" || !(first || handoff) {
                continue;
            }
            let Ok(directory) = layout::directory(&self.host.engine, run, node) else {
                // A lost checkout is not a failed command, nor permission to
                // run it again. Keep the original proof for a later recheck.
                let mut item = check.clone();
                item.status = Check::Unverifiable;
                next.verification.insert(node.clone(), item);
                continue;
            };
            let (mut item, stamp) = verification::inspect(
                self.host.clone(),
                &self.graph,
                &self.queue,
                member,
                check,
                directory,
            )
            .await?;
            if item.status == Check::Verified
                && run
                    .layout
                    .as_ref()
                    .is_some_and(|p| p.mode == wire::TeamWorkspaceMode::Worktree)
            {
                match layout::candidate(&self.host, run, node).await {
                    Ok(proof)
                        if next
                            .verified_checkouts
                            .get(node)
                            .is_some_and(|current| current != &proof) =>
                    {
                        item.status = Check::FileChanged
                    }
                    Ok(proof) => {
                        next.verified_checkouts.insert(node.clone(), proof);
                    }
                    Err(_) => item.status = Check::Unverifiable,
                }
            }
            if let Some(stamp) = stamp {
                stamps.insert(node.clone(), stamp);
            }
            next.verification.insert(node.clone(), item);
        }
        if *run != next {
            self.publish(run, &next)?;
        }
        Ok(next)
    }
    async fn prepare(&self, run: &WorkspaceRun, n: &wire::TeamNode) -> Result<WorkspaceMember> {
        let graph = &self.graph;
        let key = slot(graph, n)?;
        let t = match existing(&self.host, graph, n)? {
            Some(t) => {
                let reply = self
                    .call(run, "thread/resume", json!({"threadId":t}))
                    .await?;
                ensure!(reply["thread"]["id"] == t, "team_binding_invalid");
                t
            }
            None => {
                let reply = self
                    .call(run, "thread/start", json!({"clientRequestId":key}))
                    .await?;
                let t = existing(&self.host, graph, n)?.context("team_creation_unknown")?;
                ensure!(reply["thread"]["id"] == t, "team_binding_invalid");
                t
            }
        };
        ensure!(t != self.host.thread, "team_binding_invalid");
        let work = if n.is_reserved_member() {
            let work = format!("team-{key}");
            let reply = self
                .call(
                    run,
                    "team/work/create",
                    json!({"threadId":t,"workId":work,"requestId":key,"title":n.title}),
                )
                .await?;
            ensure!(
                reply["threadId"] == t && reply["workId"] == work,
                "team_binding_invalid"
            );
            work
        } else {
            n.work_id.clone()
        };
        self.host.check(&t, &work)?;
        let row = self.receipt(&t, run.members.get(&n.node_id)).await?;
        if row.state != "ready" {
            return Ok(row);
        }
        if let Some(expert) = &n.expert {
            let mut result = self
                .call(run, "thread/expert", json!({"threadId":t}))
                .await?;
            if result["expert"].is_null() {
                let revision = result.get("revision").context("team_expert_changed")?;
                result=self.call(run,"thread/expert",json!({"threadId":t,"change":{"expectedRevision":revision,"expert":expert}})).await?;
            }
            let definition = &result["expert"]["definition"];
            let required = serde_json::to_value(expert)?;
            ensure!(
                ["id", "version", "definitionSha256"]
                    .iter()
                    .all(|k| !required[*k].is_null() && required[*k] == definition[*k]),
                "team_expert_changed"
            );
        }
        Ok(row)
    }
    async fn submit(
        &self,
        run: &WorkspaceRun,
        n: &wire::TeamNode,
        roster: &BTreeMap<String, WorkspaceMember>,
        stamps: &BTreeMap<String, String>,
    ) -> Result<WorkspaceRun> {
        let mut next = run.clone();
        let m = &run.members[&n.node_id];
        let t = &m.thread_id;
        ensure!(m.state == "ready" && ready(n, run), "team_control_changed");
        for dep in &n.depends_on {
            let prior = &run.members[dep];
            ensure!(
                self.receipt(&prior.thread_id, Some(prior)).await? == *prior,
                "team_dependency_changed"
            );
        }
        let mut message = brief::brief(&self.graph, n, run.english, roster);
        ensure!(!message.is_empty(), "team_assignment_invalid");
        if let Some(view) = layout::directory(&self.host.engine, run, &n.node_id)? {
            message.push_str(if run.english {
                "

Approved execution directory · "
            } else {
                "

本次授权的工作目录 · "
            });
            message.push_str(&json!(view.path).to_string());
            message.push_str(if view.read_only {"
Read only. Do not write files or execute shell commands."}else{"
Keep all changes in this directory. Do not switch branches or worktrees, commit, merge, push or remove a checkout."});
            for dep in &n.depends_on {
                if let Some(source) = layout::directory(&self.host.engine, run, dep)? {
                    message.push_str(&format!(
                        "
Direct prerequisite {} · {} · inspect the originating session before using its outputs.",
                        dep,
                        json!(source.path)
                    ));
                }
            }
        }
        if let Some(check) = run.verification.get(&n.node_id) {
            verification::append_instructions(&mut message, check, run.english);
        }
        let observed = self.receipt(t, Some(m)).await?;
        if observed.state != "ready" {
            next.members.insert(n.node_id.clone(), observed);
            self.publish(run, &next)?;
            return Ok(next);
        }
        let mut files = Vec::new();
        for dependency in &n.depends_on {
            if let Some(path) = run
                .verification
                .get(dependency)
                .and_then(|check| check.rule.file.as_deref())
            {
                files.push((
                    dependency.clone(),
                    path.replace('\\', "/"),
                    stamps
                        .get(dependency)
                        .context("team_check_missing")?
                        .clone(),
                ));
            }
        }
        // A crash past this point requires reconciliation of the exact key.
        next.members.get_mut(&n.node_id).unwrap().state = "submitting".into();
        self.publish(run, &next)?;
        let host = self.host.clone();
        let graph = self.graph.clone();
        let run_id = next.run_id.clone();
        let scopes = files
            .iter()
            .map(|(key, _, _)| layout::directory(&host.engine, &next, key))
            .collect::<Result<Vec<_>>>()?;
        let result = self
            .queue
            .call_if(
                "turn/start",
                json!({"threadId":t,"clientMessageId":message_id(&self.graph,t),
            "input":[{"type":"text","text":message}]}),
                move || {
                    authorized(&host, &graph, &run_id, "running")?;
                    for (item, dir) in files.iter().zip(scopes.iter()) {
                        let path = dir
                            .as_ref()
                            .map(|d| d.path.clone())
                            .unwrap_or_else(|| host.engine.state.cwd());
                        verification::at_admission(&path, std::slice::from_ref(item))?;
                    }
                    Ok(())
                },
            )
            .await;
        let changed = result
            .as_ref()
            .err()
            .and_then(|error| error.downcast_ref::<verification::Changed>());
        if changed.is_some()
            || result.as_ref().is_err_and(|error| {
                matches!(
                    error.to_string().as_str(),
                    "team_control_changed" | "team_turn_busy"
                )
            })
        {
            let busy = result
                .as_ref()
                .is_err_and(|e| e.to_string() == "team_turn_busy");
            // No registration happened. Release only this reservation, even
            // if a concurrent pause or stop has changed the control revision.
            for _ in 0..3 {
                let current = self.read()?;
                if current.run_id != next.run_id
                    || current.members.get(&n.node_id) != next.members.get(&n.node_id)
                {
                    break;
                }
                let mut released = current.clone();
                if let Some(problem) = changed {
                    let check = released
                        .verification
                        .get_mut(&problem.node)
                        .context("team_check_missing")?;
                    check.status = problem.status;
                }
                let mut item = m.clone();
                if busy {
                    item.state = "busy".into()
                }
                released.members.insert(n.node_id.clone(), item);
                if self.publish(&current, &released).is_ok() {
                    if current.state == "running" && (busy || changed.is_some()) {
                        return Ok(released);
                    }
                    break;
                }
            }
            bail!("team_control_changed");
        }
        let mut accepted = next.clone();
        let member = accepted.members.get_mut(&n.node_id).unwrap();
        let expert_changed = result
            .as_ref()
            .is_err_and(|e| e.to_string() == "team_expert_changed");
        if expert_changed
            || result
                .as_ref()
                .is_err_and(|e| e.to_string() == "team_call_refused")
        {
            let check = self.receipt(t, None).await?;
            if check.state == "ready" {
                member.state = if expert_changed { "expert" } else { "failed" }.into()
            } else {
                *member = check
            }
        } else if let Ok(reply) = result
            && let Some(turn) = reply["turn"]["id"].as_str().filter(|s| valid_id(s))
        {
            member.turn_id = Some(turn.into());
            member.state = "running".into();
        } else {
            *member = self.receipt(t, Some(member)).await?;
        }
        self.publish(&next, &accepted)?;
        Ok(accepted)
    }
    // Each receipt is independent during cancellation. A damaged or
    // temporarily missing attempt must not keep another owned turn alive.
    async fn stop(&mut self, run: &WorkspaceRun, initial: bool) -> Result<bool> {
        let mut next = run.clone();
        let mut uncertain = false;
        for node in &self.graph.nodes {
            let prior = run.members.get(&node.node_id);
            let thread = match prior {
                Some(member) if active(member) => member.thread_id.clone(),
                Some(_) => continue,
                None if initial => match existing(&self.host, &self.graph, node) {
                    Ok(Some(thread)) => thread,
                    Ok(None) => continue,
                    Err(_) => {
                        uncertain = true;
                        continue;
                    }
                },
                None => continue,
            };
            let observed = match self.receipt(&thread, prior).await {
                Ok(row) => row,
                Err(_) => {
                    uncertain = true;
                    if let Some(member) = next.members.get_mut(&node.node_id) {
                        member.state = "unknown".into();
                    }
                    continue;
                }
            };
            if observed.state == "unknown" {
                uncertain = true;
            } else if observed.state == "running"
                && let Some(turn) = &observed.turn_id
            {
                let key = (thread.clone(), turn.clone());
                if !self.interrupted.contains(&key) {
                    let reply = self
                        .call(
                            run,
                            "turn/interrupt",
                            json!({"threadId":thread,"turnId":turn}),
                        )
                        .await;
                    if reply.is_ok_and(|r| r["interrupted"] == true) {
                        self.interrupted.insert(key);
                    } else {
                        uncertain = true;
                    }
                }
            }
            if observed.state != "ready" || prior.is_some() {
                next.members.insert(node.node_id.clone(), observed);
            }
        }
        let waiting = uncertain || next.members.values().any(active);
        if !waiting {
            next.state = "stopped".into();
        }
        if &next != run {
            self.publish(run, &next)?;
        }
        ensure!(!uncertain, "team_receipt_unknown");
        Ok(waiting)
    }

    async fn tick(&mut self, prior: &WorkspaceRun, initial: bool) -> Result<bool> {
        if prior.state == "stopping" {
            return self.stop(prior, initial).await;
        }
        let mut run = self.reconcile(prior, initial).await?;
        let active_count = run.members.values().filter(|m| active(m)).count();
        if run.members.values().any(|m| m.state == "unknown") {
            bail!("team_receipt_unknown");
        }
        let mut stamps = BTreeMap::new();
        if !run.verification.is_empty() {
            run = self.verify(&run, &[], &mut stamps).await?;
        }
        let mut unavailable = self.unavailable.clone();
        let mut batch = candidates(&self.graph, &run, &unavailable);
        if !batch.is_empty()
            && run
                .layout
                .as_ref()
                .is_some_and(|policy| policy.mode == wire::TeamWorkspaceMode::Protected)
        {
            let mut waiting =
                self.host
                    .store
                    .team_protected_waiting(&self.host.root, &self.host.thread, &run)?;
            waiting.retain(|id| {
                self.graph
                    .nodes
                    .iter()
                    .any(|n| &n.node_id == id && ready(n, &run))
            });
            if run.waiting_directories != waiting {
                let old = run.clone();
                run.waiting_directories = waiting.clone();
                self.publish(&old, &run)?;
            }
            if !waiting.is_empty() {
                unavailable.extend(waiting);
                batch = candidates(&self.graph, &run, &unavailable);
                if batch.is_empty() {
                    return Ok(true);
                }
            }
        }
        if !batch.is_empty() && !run.verification.is_empty() {
            let deps = batch
                .iter()
                .flat_map(|n| n.depends_on.iter().cloned())
                .collect::<Vec<_>>();
            if !deps.is_empty() {
                let checked = self.verify(&run, &deps, &mut stamps).await?;
                if checked != run {
                    return Ok(true);
                }
            }
        }
        batch.retain(|n| ready(n, &run));
        if batch.is_empty() {
            if active_count != 0 {
                return Ok(true);
            }
            let mut next = run.clone();
            next.state = match run.state.as_str() {
                _ if self.graph.nodes.iter().all(|n| run.accepted(&n.node_id)) => "completed",
                _ if run.verification.values().any(|v| v.status.recheckable()) => "paused",
                "paused" => "paused",
                _ if !self.unavailable.is_empty() => "paused",
                _ if run.confirmation_required()
                    && self.graph.nodes.iter().any(|n| ready(n, &run)) =>
                {
                    "paused"
                }
                _ => "blocked",
            }
            .into();
            self.publish(&run, &next)?;
            return Ok(false);
        }
        // Pin each reservation before thread/start can create its first
        // durable side effect. Pausing mid-batch cannot change its fingerprint.
        let mut pinned = run.clone();
        pinned.preparing.extend(
            batch
                .iter()
                .filter(|n| !run.members.contains_key(&n.node_id))
                .map(|n| n.node_id.clone()),
        );
        self.publish(&run, &pinned)?;
        run = pinned;
        let mut prepared = run.clone();
        for n in &batch {
            prepared.preparing.remove(&n.node_id);
            if let Some(identity) = layout::allocate(&self.host, &run, &n.node_id).await? {
                prepared.directories.insert(n.node_id.clone(), identity);
            }
            match self.prepare(&run, n).await {
                Ok(row) => {
                    prepared.members.insert(n.node_id.clone(), row);
                }
                Err(error)
                    if matches!(
                        error.to_string().as_str(),
                        "team_expert_changed" | "team_call_refused"
                    ) =>
                {
                    self.unavailable.insert(n.node_id.clone());
                    if let Some(thread_id) = existing(&self.host, &self.graph, n)? {
                        prepared.members.insert(
                            n.node_id.clone(),
                            WorkspaceMember {
                                thread_id,
                                turn_id: None,
                                state: if error.to_string() == "team_expert_changed" {
                                    "expert"
                                } else {
                                    "unavailable"
                                }
                                .into(),
                            },
                        );
                    }
                    if run.strict {
                        prepared.state = "paused".into();
                        self.publish(&run, &prepared)?;
                        return Ok(prepared.members.values().any(active));
                    }
                }
                Err(error) => return Err(error),
            }
        }
        self.publish(&run, &prepared)?;
        let roster = prepared.members.clone();
        unavailable.extend(self.unavailable.iter().cloned());
        run = prepared;
        for n in batch {
            if !run.members.contains_key(&n.node_id)
                || !candidates(&self.graph, &run, &unavailable).contains(&n)
            {
                continue;
            }
            run = self.submit(&run, n, &roster, &stamps).await?;
            if run.members[&n.node_id].state == "expert" {
                self.unavailable.insert(n.node_id.clone());
                if run.strict {
                    let mut paused = run.clone();
                    paused.state = "paused".into();
                    self.publish(&run, &paused)?;
                    return Ok(paused.members.values().any(active));
                }
            }
            if run.members[&n.node_id].state == "busy" {
                let count = self.busy_counts.entry(n.node_id.clone()).or_default();
                *count += 1;
                if *count >= 8 {
                    self.unavailable.insert(n.node_id.clone());
                }
            }
        }
        Ok(true)
    }
}

pub(super) async fn drive(
    host: Arc<Host>,
    graph: wire::TeamGraph,
    queue: team_queue::Sender,
    events: Option<mpsc::Sender<Value>>,
) -> bool {
    let wake = Arc::new(tokio::sync::Notify::new());
    let mut driver = Driver {
        host,
        graph: Arc::new(graph),
        queue: queue.with_wake(wake.clone()),
        events,
        interrupted: BTreeSet::new(),
        unavailable: BTreeSet::new(),
        busy_counts: BTreeMap::new(),
    };
    let mut failures = 0;
    let mut initial = true;
    loop {
        let Ok(run) = driver.read() else { return false };
        if run.graph_revision > driver.graph.graph_revision
            || run.settled()
            || run.state == "unknown"
        {
            break;
        }
        match driver.tick(&run, initial).await {
            Ok(false) => break,
            Ok(true) => {
                failures = 0;
                initial = false;
            }
            Err(error) => {
                if error.to_string() == "team_directory_busy" {
                    // A concurrent project won the reservation after preview.
                    // The next tick can select a different ready sibling.
                    continue;
                }
                if error.to_string() == "team_control_changed"
                    && driver.read().is_ok_and(|r| r != run)
                {
                    continue;
                }
                failures += 1;
                if failures >= 5 {
                    if let Ok(mut current) = driver.read()
                        && current.state == "running"
                    {
                        let old = current.clone();
                        current.state = "unknown".into();
                        let _ = driver.publish(&old, &current);
                    }
                    tracing::warn!(
                        stage = match error.to_string().as_str() {
                            "team_receipt_unknown" => "receipt",
                            "team_expert_changed" => "expert",
                            "team_binding_invalid" => "binding",
                            "team_assignment_invalid" => "assignment",
                            _ => "dispatch",
                        },
                        "Team workspace requires reconciliation"
                    );
                    return false;
                }
            }
        }
        let delay = if failures == 0 {
            1200
        } else {
            400u64 << failures
        };
        tokio::select! {
            ()=wake.notified()=>{},
            ()=tokio::time::sleep(Duration::from_millis(delay))=>{},
        }
    }
    true
}
