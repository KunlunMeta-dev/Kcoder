//! Construct the workspace member's user message from the authorized roster.
//! Project data never enters system instructions or tool arguments here.
use super::*;
use kcoder_types::team_work::TeamPriority;

pub(super) fn brief(
    graph: &wire::TeamGraph,
    node: &wire::TeamNode,
    english: bool,
    members: &BTreeMap<String, WorkspaceMember>,
) -> String {
    compose(graph, node, english, members).unwrap_or_default()
}

fn compose(
    graph: &wire::TeamGraph,
    node: &wire::TeamNode,
    english: bool,
    members: &BTreeMap<String, WorkspaceMember>,
) -> Option<String> {
    let label = |en: &'static str, zh: &'static str| if english { en } else { zh };
    let mut threads = std::collections::BTreeSet::from([graph.thread_id.as_str()]);
    for (id, member) in members {
        let task = graph.nodes.iter().find(|n| n.node_id == *id)?;
        let thread = member.thread_id.as_str();
        if !kcoder_types::team_work::valid_id(thread)
            || !threads.insert(thread)
            || (task.is_reserved_member() && thread == task.source_thread_id)
            || (!task.is_reserved_member() && thread != task.source_thread_id)
        {
            return None;
        }
    }
    let own = members.get(&node.node_id)?;
    let number = graph.nodes.iter().position(|n| n == node)? + 1;
    let mut lines = vec![
        format!("{} · {}", label("Project", "项目"), graph.title),
        format!(
            "{} · {number:02} / {}",
            label("Member", "成员"),
            graph.nodes.len()
        ),
        format!(
            "{} · {}",
            label("Your thread ID", "本会话 ID"),
            own.thread_id
        ),
        format!(
            "{} · {}",
            label("Your assignment", "本会话任务"),
            node.title.as_ref()?
        ),
    ];
    if let Some(expert) = &node.expert {
        lines.push(format!(
            "{} · {} @ {}",
            label("Expert", "专家"),
            expert.id,
            expert.version
        ));
    }
    if let Some(priority) = node.priority {
        let value = match priority {
            TeamPriority::Low => "low",
            TeamPriority::Normal => "normal",
            TeamPriority::High => "high",
        };
        lines.push(format!("{} · {value}", label("Priority", "优先级")));
    }
    let reference = |index: usize, task: &wire::TeamNode, member: &WorkspaceMember| {
        Some(format!(
            "– {:02} · {} ({})",
            index + 1,
            task.title.as_ref()?,
            member.thread_id
        ))
    };
    if !node.depends_on.is_empty() {
        lines.push(String::new());
        lines.push(
            label(
                "Direct inputs · verify the actual output before relying on it",
                "前置任务 · 先核对实际成果，再使用",
            )
            .into(),
        );
        for id in &node.depends_on {
            let (index, task) = graph
                .nodes
                .iter()
                .enumerate()
                .find(|(_, n)| n.node_id == *id)?;
            let prior = members.get(id)?;
            if task == node || prior.state != "completed" || prior.turn_id.is_none() {
                return None;
            }
            lines.push(reference(index, task, prior)?);
        }
    }
    let mut peers = Vec::new();
    let mut downstream = Vec::new();
    for (index, task) in graph.nodes.iter().enumerate() {
        if task == node {
            continue;
        }
        if task.depends_on.contains(&node.node_id) {
            downstream.push(format!("{:02}", index + 1));
        }
        let Some(peer) = members.get(&task.node_id) else {
            continue;
        };
        let status = match peer.state.as_str() {
            "running" => label("Already running", "已在执行"),
            "ready" => label("Same batch", "同批派发"),
            _ => continue,
        };
        peers.push(format!("{} · {status}", reference(index, task, peer)?));
    }
    if !peers.is_empty() {
        lines.push(String::new());
        lines.push(
            label(
                "Parallel peers · scope and thread ID at dispatch",
                "并行协作 · 派发时的分工与会话 ID",
            )
            .into(),
        );
        lines.extend(peers);
        lines.push(label(
            "Coordinate overlapping changes directly if needed. Leave each peer’s assignment to them.",
            "各自完成分工。修改范围重叠时，自主联系对方协商。",
        ).into());
    }
    if !downstream.is_empty() {
        lines.push(String::new());
        lines.push(format!(
            "{} · {}",
            label("Handoff for tasks", "交付给后续任务"),
            downstream.join(", ")
        ));
        lines.push(
            label(
                "Leave usable outputs and indicate their locations, interface and checks.",
                "请留下可用成果，说明位置、接口约定和验证结果。",
            )
            .into(),
        );
    }
    lines.push(String::new());
    lines.push(
        label(
            "Deliver your assigned result with checks and any unresolved limitations.",
            "请交付本项任务的实际成果，说明核验结果和未解决的问题。",
        )
        .into(),
    );
    Some(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (wire::TeamGraph, BTreeMap<String, WorkspaceMember>) {
        let mut nodes = vec![];
        let mut members = BTreeMap::new();
        for (id, state, deps) in [
            ("Input", "completed", vec![]),
            ("Parallel", "running", vec![]),
            ("Check", "ready", vec!["Input"]),
            ("Other", "ready", vec![]),
            ("Final", "", vec!["Check"]),
            ("Hidden", "completed", vec![]),
            ("Failed", "failed", vec![]),
        ] {
            nodes.push(serde_json::json!({
                "nodeId": id, "title": id, "dependsOn": deps, "scopeRef": "prepare",
                "workId": format!("slot-{id}"), "sourceThreadId": format!("slot-{id}")
            }));
            if !state.is_empty() {
                members.insert(
                    id.to_owned(),
                    WorkspaceMember {
                        thread_id: format!("thread-{id}"),
                        turn_id: (state != "ready").then(|| format!("turn-{id}")),
                        state: state.into(),
                    },
                );
            }
        }
        nodes[2]["priority"] = serde_json::json!("high");
        nodes[2]["expert"] = serde_json::json!({
            "id": "auditor", "version": "v1", "definitionSha256": "1".repeat(64)
        });
        let graph = serde_json::from_value(serde_json::json!({
            "graphId":"graph", "threadId":"root", "workId":"team-project-demo",
            "graphRevision":1, "state":"draft", "title":"Review", "nodes":nodes, "attempts":[]
        }))
        .unwrap();
        (graph, members)
    }

    #[test]
    fn member_brief_matches_preview_with_actual_handoffs_and_active_peers_only() {
        let (graph, members) = fixture();
        let node = &graph.nodes[2];
        assert_eq!(
            brief(&graph, node, true, &members),
            "Project · Review
Member · 03 / 7
Your thread ID · thread-Check
Your assignment · Check
Expert · auditor @ v1
Priority · high

Direct inputs · verify the actual output before relying on it
– 01 · Input (thread-Input)

Parallel peers · scope and thread ID at dispatch
– 02 · Parallel (thread-Parallel) · Already running
– 04 · Other (thread-Other) · Same batch
Coordinate overlapping changes directly if needed. Leave each peer’s assignment to them.

Handoff for tasks · 05
Leave usable outputs and indicate their locations, interface and checks.

Deliver your assigned result with checks and any unresolved limitations."
        );
        assert_eq!(
            brief(&graph, node, false, &members),
            "项目 · Review
成员 · 03 / 7
本会话 ID · thread-Check
本会话任务 · Check
专家 · auditor @ v1
优先级 · high

前置任务 · 先核对实际成果，再使用
– 01 · Input (thread-Input)

并行协作 · 派发时的分工与会话 ID
– 02 · Parallel (thread-Parallel) · 已在执行
– 04 · Other (thread-Other) · 同批派发
各自完成分工。修改范围重叠时，自主联系对方协商。

交付给后续任务 · 05
请留下可用成果，说明位置、接口约定和验证结果。

请交付本项任务的实际成果，说明核验结果和未解决的问题。"
        );
    }

    #[test]
    fn member_brief_does_not_substitute_a_slot_or_unconfirmed_input() {
        let (graph, mut members) = fixture();
        let node = &graph.nodes[2];
        members.get_mut("Input").unwrap().state = "running".into();
        assert!(brief(&graph, node, true, &members).is_empty());
        members.get_mut("Input").unwrap().state = "completed".into();
        members.get_mut("Input").unwrap().thread_id = "thread-Check".into();
        assert!(brief(&graph, node, true, &members).is_empty());
        members.get_mut("Input").unwrap().thread_id = "slot-Input".into();
        assert!(brief(&graph, node, false, &members).is_empty());
        members.remove("Input");
        assert!(brief(&graph, node, true, &members).is_empty());
    }
}
