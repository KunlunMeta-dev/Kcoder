//! Captures the conversation a group room is started from. Native reads the thread's own
//! history with the same visible-message projection as `thread/read`, so the snapshot holds
//! only what the user saw of that one conversation: user and assistant messages, without
//! tool output, other threads or anything from settings.
use super::*;
use crate::app_server::transcript_window;
use kcoder_types::group_chat::{GROUP_SOURCE_MAX_CHARS, SourceConversation};
use std::collections::HashMap;

/// `None` when the conversation has no visible user or assistant text yet.
pub(super) fn capture(
    workspace: &QueryEngine,
    runtime: &tokio::runtime::Handle,
    thread_id: &str,
) -> Result<Option<SourceConversation>> {
    let history_path = thread_history_path(workspace, thread_id)?;
    let resident = thread_id == workspace.session_id();
    if resident {
        runtime
            .block_on(workspace.state.flush_history())
            .context("GROUP_CHAT_SOURCE_UNAVAILABLE")?;
    }
    let entries = match kcoder_state::load_transcript_history(&history_path) {
        Ok(entries) => entries,
        Err(error) if resident && error_is_not_found(&error) => Vec::new(),
        Err(error) => return Err(error.context("GROUP_CHAT_SOURCE_UNAVAILABLE")),
    };
    let thread = if resident {
        thread_snapshot(workspace, false)
    } else {
        persisted_thread_value(workspace, thread_id, &history_path, false)?
    };
    let title = thread["title"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_owned();
    let page = transcript_window::project(
        entries,
        transcript_window::Artifacts {
            thread_id: thread_id.to_owned(),
            attempts: Vec::new(),
            turn_ids: HashMap::new(),
            client_ids: HashMap::new(),
            outcomes: HashMap::new(),
            approvals: Vec::new(),
            file_changes: HashMap::new(),
            review_evidence: HashMap::new(),
            file_captures: HashMap::new(),
        },
        None,
        None,
    );
    let lines: Vec<String> = page
        .messages
        .iter()
        .filter_map(|message| {
            let speaker = match message.role.as_str() {
                "user" => "User",
                "assistant" => "Assistant",
                _ => return None,
            };
            let text = message.content.trim();
            (!text.is_empty()).then(|| format!("{speaker}: {text}"))
        })
        .collect();
    Ok(snapshot(thread_id, title, &lines))
}

/// Keeps the latest messages that fit; a message that alone exceeds the bound keeps its end.
fn snapshot(thread_id: &str, title: String, lines: &[String]) -> Option<SourceConversation> {
    if lines.is_empty() {
        return None;
    }
    let mut kept: Vec<String> = Vec::new();
    let mut used = 0_usize;
    for line in lines.iter().rev() {
        let separator = usize::from(!kept.is_empty()) * 2;
        let length = line.chars().count();
        if used + separator + length <= GROUP_SOURCE_MAX_CHARS {
            kept.push(line.clone());
            used += separator + length;
            continue;
        }
        if kept.is_empty() {
            let skip = length - GROUP_SOURCE_MAX_CHARS;
            kept.push(line.chars().skip(skip).collect());
        }
        break;
    }
    let truncated = kept.len() < lines.len() || kept.last() != lines.first();
    kept.reverse();
    let transcript = kept.join("\n\n");
    let sha256 = format!("{:x}", Sha256::digest(transcript.as_bytes()));
    Some(SourceConversation {
        thread_id: thread_id.to_owned(),
        title: title.chars().take(200).collect(),
        messages: u32::try_from(lines.len()).unwrap_or(u32::MAX),
        truncated,
        sha256,
        transcript,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_latest_messages_within_the_bound() {
        let lines: Vec<String> = (0..10)
            .map(|index| format!("User: {}", index.to_string().repeat(4_000)))
            .collect();
        let source = snapshot("thread-1", "Title".into(), &lines).unwrap();
        assert!(source.truncated);
        assert_eq!(source.messages, 10);
        assert!(source.transcript.chars().count() <= GROUP_SOURCE_MAX_CHARS);
        assert!(source.transcript.ends_with(&"9".repeat(4_000)));
        assert!(!source.transcript.contains(&"0".repeat(4_000)));
        source.validate_shape().unwrap();
    }

    #[test]
    fn a_short_conversation_is_kept_whole_and_an_empty_one_is_none() {
        let lines = vec!["User: hi".to_owned(), "Assistant: hello".to_owned()];
        let source = snapshot("thread-1", String::new(), &lines).unwrap();
        assert!(!source.truncated);
        assert_eq!(source.transcript, "User: hi\n\nAssistant: hello");
        assert!(snapshot("thread-1", String::new(), &[]).is_none());
    }

    #[test]
    fn one_oversized_message_keeps_its_end() {
        let lines = vec![format!("User: {}", "x".repeat(GROUP_SOURCE_MAX_CHARS + 50))];
        let source = snapshot("thread-1", String::new(), &lines).unwrap();
        assert!(source.truncated);
        assert_eq!(source.transcript.chars().count(), GROUP_SOURCE_MAX_CHARS);
    }
}
