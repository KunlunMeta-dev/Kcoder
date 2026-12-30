//! Capture a completed member's evidence once. A read or a status poll may
//! only project it. Recheck file identity before releasing each dependent.
use super::*;

pub(super) fn append_instructions(message: &mut String, check: &WorkspaceCheck, english: bool) {
    let label = |en: &'static str, zh: &'static str| if english { en } else { zh };
    message.push_str(label(
        "\n\nAcceptance criteria selected by the user. Respect the original permissions and approval flow.",
        "\n\n用户选择的交付条件。请遵守原会话的权限和审批流程。"));
    if let Some(path) = &check.rule.file {
        message.push_str(label(
            "\nDeliver a regular file relative to this workspace at ",
            "\n请在工作区中交付普通文件 ",
        ));
        message.push_str(&json!(path).to_string());
    }
    if let Some(cmd) = &check.rule.command {
        message.push_str(label("\nRun this exact command in the foreground with the built-in shell at the workspace root. Use the original command without the surrounding JSON quotes. Report its exit status. If unavailable, explain why. ",
            "\n请在工作区根目录中使用内置终端以前台方式执行以下完整命令，使用 JSON 字符串解码后的原命令，说明实际退出码。若无法执行，请说明原因。"));
        message.push_str(&json!(cmd).to_string());
    }
}

pub(super) async fn inspect(
    host: Arc<Host>,
    graph: &wire::TeamGraph,
    queue: &team_queue::Sender,
    member: &WorkspaceMember,
    check: &WorkspaceCheck,
    directory: Option<layout::Directory>,
) -> Result<(WorkspaceCheck, Option<String>)> {
    ensure!(member.state == "completed", "team_check_invalid");
    let turn = member.turn_id.clone().context("team_check_invalid")?;
    let thread = member.thread_id.clone();
    let key = message_id(graph, &thread);
    let proof = if check.rule.command.is_some() && check.evidence_id.is_none() {
        let result = queue
            .call("turn/receipt/read", receipt_params(graph, &thread))
            .await?;
        let r = &result["receipt"];
        ensure!(
            r["threadId"] == thread && r["turnId"] == turn && r["status"] == "completed",
            "team_receipt_changed"
        );
        r["attemptId"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
    } else {
        None
    };
    let mut item = check.clone();
    tokio::task::spawn_blocking(move || -> Result<(WorkspaceCheck, Option<String>)> {
        host.scope.verify()?;
        let workspace = directory
            .as_ref()
            .map(|view| view.path.clone())
            .unwrap_or_else(|| host.engine.state.cwd());
        if let Some(command) = item.rule.command.as_deref()
            && item.evidence_id.is_none()
        {
            let Some(id) = proof else {
                item.status = Check::Unverifiable;
                return Ok((item, None));
            };
            match evidence::verify(&host.engine, &thread, &turn, &id, &key, command, &workspace) {
                Ok(Some(receipt)) => {
                    item.evidence_id = Some(receipt.evidence_id);
                    item.exit_code = Some(receipt.exit_code);
                    item.ordinal = Some(receipt.ordinal);
                    if !receipt.passed || receipt.exit_code != 0 {
                        item.status = Check::CommandFailed;
                        return Ok((item, None));
                    }
                }
                Ok(None) => {
                    item.status = Check::CommandMissing;
                    return Ok((item, None));
                }
                Err(_) => {
                    item.status = Check::Unverifiable;
                    return Ok((item, None));
                }
            }
        }
        let mut stamp = None;
        if let Some(file) = &item.rule.file {
            let relative = file.replace('\\', "/");
            let observed = if item.status == Check::Verified {
                deliverable::verify_stamped(&workspace, &relative)
                    .map(|(digest, revision)| (digest, Some(revision)))
            } else {
                deliverable::verify(&workspace, &relative).map(|digest| (digest, None))
            };
            match observed {
                Ok((digest, _)) if item.digest.as_ref().is_some_and(|d| *d != digest) => {
                    item.status = Check::FileChanged;
                    return Ok((item, None));
                }
                Ok((digest, revision)) => {
                    item.digest = Some(digest);
                    stamp = revision
                }
                Err(error) => {
                    item.status = file_error(&error);
                    return Ok((item, None));
                }
            }
        }
        host.scope.verify()?;
        item.status = Check::Verified;
        Ok((item, stamp))
    })
    .await?
}

fn file_error(error: &anyhow::Error) -> Check {
    if error.to_string() == "team_file_missing" {
        Check::FileMissing
    } else {
        Check::Unverifiable
    }
}

/// Never include file paths or command text in transport errors.
#[derive(Debug)]
pub(super) struct Changed {
    pub node: String,
    pub status: Check,
}
impl std::fmt::Display for Changed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("team_delivery_changed")
    }
}
impl std::error::Error for Changed {}

/// Called on the queue's blocking worker at final admission. A batch can
/// wait behind other projects, so its earlier proof alone is insufficient.
pub(super) fn at_admission(
    workspace: &std::path::Path,
    files: &[(String, String, String)],
) -> Result<()> {
    for (node, path, expected) in files {
        let status = match deliverable::stamp(workspace, path) {
            Ok(current) if &current == expected => continue,
            Ok(_) => Check::FileChanged,
            Err(error) => file_error(&error),
        };
        return Err(Changed {
            node: node.clone(),
            status,
        }
        .into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn file_replaced_or_removed_in_queue_prevents_turn_admission() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("deliverable.txt");
        std::fs::write(&path, "original")?;
        let (_, stamp) = deliverable::verify_stamped(dir.path(), "deliverable.txt")?;
        let files = vec![("one".to_owned(), "deliverable.txt".to_owned(), stamp)];
        at_admission(dir.path(), &files)?;
        for status in [Check::FileChanged, Check::FileMissing] {
            let (sender, mut queue) = team_queue::channel();
            let (out, _rx) = mpsc::channel(1);
            let root = dir.path().to_path_buf();
            let guards = files.clone();
            let caller = tokio::spawn(async move {
                sender
                    .call_if("turn/start", json!({"threadId":"member"}), move || {
                        at_admission(&root, &guards)
                    })
                    .await
            });
            queue.receive().await;
            if status == Check::FileChanged {
                std::fs::rename(&path, dir.path().join("retired.txt"))?;
                std::fs::write(&path, "modified")?;
            } else {
                std::fs::remove_file(&path)?;
            }
            assert!(queue.take(&out, true).is_none());
            let err = caller.await?.unwrap_err();
            let rejected = err.downcast_ref::<Changed>().unwrap();
            assert_eq!(rejected.node, "one");
            assert_eq!(rejected.status, status);
            assert!(queue.is_idle());
        }
        Ok(())
    }
}
