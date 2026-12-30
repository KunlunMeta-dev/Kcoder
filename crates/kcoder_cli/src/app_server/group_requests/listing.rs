use super::*;
use kcoder_app_protocol::group_chat::{
    GROUP_CHAT_LIST_MAX_ROOMS, GroupChatListParams, GroupChatListResult, GroupChatRoomSummary,
};
use kcoder_engine::group_chat::creation::GroupCreationListEntry;
use std::time::Instant;

const SNAPSHOT_LIFETIME: Duration = Duration::from_secs(120);

#[derive(Clone, Default)]
pub(super) struct ListCache(Arc<StdMutex<Option<Snapshot>>>, Arc<StdMutex<TopicReaders>>);

/// Rooms are created blank and get their topic from a later charter update, which only
/// the room log records, so the list reads the current topic rather than the creation
/// receipt. One reader per listed room stays open and refreshes incrementally; at most a
/// page of them is kept.
#[derive(Default)]
struct TopicReaders(Vec<(GroupRoomId, PathBuf, GroupProjectionReader)>);

impl TopicReaders {
    fn summary(&mut self, history: &Path, room: &GroupRoomId) -> Result<GroupChatRoomSummary> {
        let directory = kcoder_state::session_dir_path(history, room.as_str());
        let index = match self
            .0
            .iter()
            .position(|(id, path, _)| id == room && path == &directory)
        {
            Some(index) => index,
            None => {
                if self.0.len() >= GROUP_CHAT_LIST_MAX_ROOMS {
                    self.0.remove(0);
                }
                let reader = GroupProjectionReader::open(&directory, room.clone())?;
                self.0.push((room.clone(), directory, reader));
                self.0.len() - 1
            }
        };
        let reader = &mut self.0[index].2;
        reader.refresh()?;
        let projection = reader.projection();
        let state = projection.room().context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
        let needs_reply = projection.pending_user_question().is_some()
            || state
                .paused
                .is_some_and(|reason| reason != kcoder_types::group_chat::PauseReason::User)
            || (!state.policy.model_auto_arbitration()
                && state.phase == kcoder_types::group_chat::GroupPhase::UserResolving
                && state.decisions.iter().any(|decision| {
                    decision.resolution.is_none()
                        && decision.state == kcoder_types::group_chat::DecisionState::Tallied
                }));
        Ok(GroupChatRoomSummary {
            phase: Some(state.phase),
            room_id: room.clone(),
            topic: state.charter.topic.clone(),
            needs_user_reply: needs_reply.then_some(true),
        })
    }
}

impl std::fmt::Debug for ListCache {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("GroupListCache")
    }
}

struct Snapshot {
    id: String,
    at: Instant,
    history: PathBuf,
    owner: IntegrationOwner,
    journal: GroupCreationJournal,
    entries: Vec<GroupCreationListEntry>,
}

impl ListCache {
    pub(super) fn page(
        &self,
        history: &Path,
        native: &NativeIntegrationContext,
        params: GroupChatListParams,
        cancelled: &CancellationToken,
    ) -> Result<Value> {
        let limit = params.limit.unwrap_or(GROUP_CHAT_LIST_MAX_ROOMS);
        ensure!(
            (1..=GROUP_CHAT_LIST_MAX_ROOMS).contains(&limit),
            "GROUP_CHAT_INVALID_CURSOR"
        );
        let mut cache = self
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("group list cache unavailable"))?;
        let owner = IntegrationOwner::from(native.scope());
        let offset = if let Some(cursor) = params.cursor {
            ensure!(cursor.len() <= 64, "GROUP_CHAT_INVALID_CURSOR");
            let (id, offset) = cursor
                .split_once(':')
                .context("GROUP_CHAT_INVALID_CURSOR")?;
            let offset = offset
                .parse::<usize>()
                .context("GROUP_CHAT_INVALID_CURSOR")?;
            ensure!(
                cache.as_ref().is_some_and(|snapshot| {
                    snapshot.id == id
                        && snapshot.history == history
                        && snapshot.owner == owner
                        && snapshot.at.elapsed() < SNAPSHOT_LIFETIME
                        && offset > 0
                        && offset < snapshot.entries.len()
                }),
                "GROUP_CHAT_INVALID_CURSOR"
            );
            bind_history_owner(history, native, false)?;
            offset
        } else {
            *cache = open_snapshot(history, native, owner)?;
            0
        };
        let mut result = GroupChatListResult {
            rooms: Vec::new(),
            next_cursor: None,
            unavailable: 0,
            workspace_path: None,
        };
        if let Some(snapshot) = cache.as_ref() {
            let end = (offset + limit).min(snapshot.entries.len());
            for entry in &snapshot.entries[offset..end] {
                ensure!(
                    !cancelled.is_cancelled(),
                    "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
                );
                match snapshot.journal.observe_receipt(entry) {
                    Ok(Some((room_id, created_topic))) => {
                        // A room whose log cannot be read right now keeps its listed
                        // creation topic; opening it reports the actual problem.
                        let mut summary = self
                            .1
                            .lock()
                            .ok()
                            .and_then(|mut readers| readers.summary(history, &room_id).ok())
                            .unwrap_or(GroupChatRoomSummary {
                                phase: None,
                                room_id,
                                topic: created_topic,
                                needs_user_reply: None,
                            });
                        if params.include_phase != Some(true) {
                            summary.phase = None;
                        }
                        result.rooms.push(summary)
                    }
                    Ok(None) => {}
                    Err(_) => result.unavailable += 1,
                }
            }
            bind_history_owner(history, native, false)?;
            if end < snapshot.entries.len() {
                result.next_cursor = Some(format!("{}:{end}", snapshot.id));
            }
        }
        Ok(serde_json::to_value(result)?)
    }
}

fn open_snapshot(
    history: &Path,
    native: &NativeIntegrationContext,
    owner: IntegrationOwner,
) -> Result<Option<Snapshot>> {
    match std::fs::symlink_metadata(history) {
        Ok(meta) => ensure!(meta.is_dir(), "GROUP_CHAT_AUTHORITY_UNAVAILABLE"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let directory = PrivateDirectory::open_existing(history)?;
    directory.verify_trusted_config_directory()?;
    let journal = GroupCreationJournal::open_existing(history, native.workspace_path()?)?;
    let owned = match directory.entry_metadata(OsStr::new(OWNER_LEAF)) {
        Ok(_) => true,
        Err(error) if has_io_kind(&error, std::io::ErrorKind::NotFound) => false,
        Err(error) => return Err(error),
    };
    if owned || journal.is_some() {
        bind_history_owner(history, native, false)?;
    }
    let Some(journal) = journal else {
        return Ok(None);
    };
    let entries = journal.snapshot_receipts()?;
    Ok(Some(Snapshot {
        id: uuid::Uuid::new_v4().simple().to_string(),
        at: Instant::now(),
        history: history.into(),
        owner,
        journal,
        entries,
    }))
}
