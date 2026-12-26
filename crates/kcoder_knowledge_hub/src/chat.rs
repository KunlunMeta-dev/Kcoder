//! Workspace Q&A: server-side sessions and the answer stream relay.
//!
//! Ownership: a stream belongs to the client connection ([`ChatOwner`]) that started or
//! attached it; only that owner may stop or detach it. Dropping a [`ChatStream`] (for
//! example because the owning connection closed) closes the upstream connection but never
//! stops the run: the server finishes and saves the answer, and a client can attach again.
//! Only an explicit [`KnowledgeHubService::chat_stop`] cancels a run.
//!
//! The relay forwards events in strictly increasing server sequence order, drops duplicate
//! or stale sequence numbers, counts unknown event kinds without rendering them, and ends
//! the stream with `interrupted` when the server goes quiet for longer than the idle timeout
//! (keep-alive comments count as activity) or closes the stream before `done`.
use crate::adapter::{ChatEventSource, ChatTurn, Page, UpstreamChatItem};
use crate::error::{SourceResult, invalid_request, source_error};
use crate::service::{KnowledgeHubService, Scoped, handle, require_id};
use crate::session::{Authorized, OpFuture};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChatEvent, KnowledgeHubChatMessage, KnowledgeHubChatReference,
    KnowledgeHubChatSession, KnowledgeHubErrorCode as Code,
};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

/// Default time a stream may stay silent (no event and no keep-alive) before it is
/// reported as interrupted. The server sends a keep-alive every 15 seconds.
pub const CHAT_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Concurrent answer streams per knowledge server connection, counted apart from the
/// ordinary request limit.
pub const CHAT_STREAMS_PER_CONNECTION: usize = 2;
const MAX_QUERY_CHARS: usize = 2000;

/// The client connection a stream belongs to. Create one per RPC client connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatOwner(String);

impl ChatOwner {
    pub fn new() -> Self {
        Self(format!("kho-{}", uuid::Uuid::new_v4().simple()))
    }
}

impl Default for ChatOwner {
    fn default() -> Self {
        Self::new()
    }
}

struct StreamEntry {
    owner: ChatOwner,
    connection_id: String,
    workspace_id: String,
    session_id: String,
    close: watch::Sender<bool>,
}

pub(crate) struct ChatRelay {
    idle_timeout: Duration,
    streams: Mutex<HashMap<String, StreamEntry>>,
    slots: Mutex<HashMap<String, Arc<Semaphore>>>,
}

fn state_error() -> crate::SourceError {
    source_error(Code::ServerError, "knowledge hub state is unavailable")
}

fn stream_not_found() -> crate::SourceError {
    source_error(
        Code::NotFound,
        "this answer stream is not open in this client",
    )
    .with_reason("streamNotFound")
}

impl ChatRelay {
    pub fn new(idle_timeout: Duration) -> Self {
        Self {
            idle_timeout,
            streams: Mutex::new(HashMap::new()),
            slots: Mutex::new(HashMap::new()),
        }
    }

    /// Reserve one of the connection's stream slots before any request reaches the server.
    fn reserve(&self, connection_id: &str) -> SourceResult<OwnedSemaphorePermit> {
        let semaphore = {
            let mut slots = self.slots.lock().map_err(|_| state_error())?;
            // Forget idle connections so the table stays bounded by live streams.
            slots.retain(|_, slot| {
                Arc::strong_count(slot) > 1
                    || slot.available_permits() < CHAT_STREAMS_PER_CONNECTION
            });
            slots
                .entry(connection_id.to_owned())
                .or_insert_with(|| Arc::new(Semaphore::new(CHAT_STREAMS_PER_CONNECTION)))
                .clone()
        };
        semaphore.try_acquire_owned().map_err(|_| {
            source_error(
                Code::RateLimited,
                "two answers are already streaming from this knowledge server; wait for one to finish",
            )
            .with_reason("chatStreamLimit")
        })
    }

    fn open(
        self: &Arc<Self>,
        owner: &ChatOwner,
        scope: Scoped<Box<dyn ChatEventSource>>,
        session_id: &str,
        permit: OwnedSemaphorePermit,
        after_seq: u64,
    ) -> SourceResult<ChatStream> {
        let stream_id = format!("khs-{}", uuid::Uuid::new_v4().simple());
        let workspace_id = scope.workspace_id.clone().unwrap_or_default();
        let (close, closed) = watch::channel(false);
        self.streams.lock().map_err(|_| state_error())?.insert(
            stream_id.clone(),
            StreamEntry {
                owner: owner.clone(),
                connection_id: scope.connection_id.clone(),
                workspace_id: workspace_id.clone(),
                session_id: session_id.to_owned(),
                close,
            },
        );
        Ok(ChatStream {
            stream_id: stream_id.clone(),
            connection_id: scope.connection_id,
            workspace_id,
            connection_revision: scope.connection_revision,
            session_id: session_id.to_owned(),
            source: scope.value,
            idle_timeout: self.idle_timeout,
            last_seq: after_seq,
            unknown_events: 0,
            duplicate_events: 0,
            finished: false,
            closed,
            _registration: Registration {
                relay: Arc::downgrade(self),
                stream_id,
                _permit: permit,
            },
        })
    }

    /// `(connection, workspace, session)` of an open stream owned by `owner`.
    fn owned(&self, owner: &ChatOwner, stream_id: &str) -> Option<(String, String, String)> {
        let streams = self.streams.lock().ok()?;
        let entry = streams
            .get(stream_id)
            .filter(|entry| &entry.owner == owner)?;
        Some((
            entry.connection_id.clone(),
            entry.workspace_id.clone(),
            entry.session_id.clone(),
        ))
    }

    fn detach(&self, owner: &ChatOwner, stream_id: &str) -> bool {
        let Ok(streams) = self.streams.lock() else {
            return false;
        };
        match streams.get(stream_id).filter(|entry| &entry.owner == owner) {
            Some(entry) => {
                entry.close.send_replace(true);
                true
            }
            None => false,
        }
    }

    pub fn open_streams(&self) -> usize {
        self.streams
            .lock()
            .map(|streams| streams.len())
            .unwrap_or(0)
    }
}

/// Removes the stream from the relay and frees its slot when the stream is dropped.
struct Registration {
    relay: Weak<ChatRelay>,
    stream_id: String,
    _permit: OwnedSemaphorePermit,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(relay) = self.relay.upgrade()
            && let Ok(mut streams) = relay.streams.lock()
        {
            streams.remove(&self.stream_id);
        }
    }
}

/// One relayed event: the server's sequence number and the mapped event.
#[derive(Debug, Clone, PartialEq)]
pub struct ChatStreamEvent {
    pub seq: u64,
    pub event: KnowledgeHubChatEvent,
}

/// A live answer stream owned by one client connection. Drive it with [`ChatStream::next`];
/// drop it to close the upstream connection without stopping the run.
pub struct ChatStream {
    pub stream_id: String,
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub session_id: String,
    source: Box<dyn ChatEventSource>,
    idle_timeout: Duration,
    last_seq: u64,
    unknown_events: u32,
    duplicate_events: u32,
    finished: bool,
    closed: watch::Receiver<bool>,
    _registration: Registration,
}

impl std::fmt::Debug for ChatStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatStream")
            .field("stream_id", &self.stream_id)
            .field("connection_id", &self.connection_id)
            .field("session_id", &self.session_id)
            .field("last_seq", &self.last_seq)
            .finish_non_exhaustive()
    }
}

impl ChatStream {
    /// The next event. `None` after a terminal event or once the owner detached.
    pub async fn next(&mut self) -> Option<ChatStreamEvent> {
        while !self.finished {
            if *self.closed.borrow() {
                self.finished = true;
                return None;
            }
            let item = tokio::select! {
                biased;
                changed = self.closed.changed() => {
                    if changed.is_err() || *self.closed.borrow() {
                        self.finished = true;
                        return None;
                    }
                    continue;
                }
                item = tokio::time::timeout(self.idle_timeout, self.source.next()) => item,
            };
            let (seq, mut event) = match item {
                Err(_) => {
                    return Some(
                        self.interrupt(
                            source_error(
                                Code::Unreachable,
                                "the knowledge server stopped sending the answer",
                            )
                            .with_reason("idleTimeout"),
                        ),
                    );
                }
                Ok(Err(error)) => return Some(self.interrupt(error)),
                Ok(Ok(None)) => {
                    return Some(
                        self.interrupt(
                            source_error(
                                Code::Unreachable,
                                "the knowledge server closed the answer stream early",
                            )
                            .with_reason("streamEnded"),
                        ),
                    );
                }
                Ok(Ok(Some(UpstreamChatItem::KeepAlive))) => continue,
                Ok(Ok(Some(UpstreamChatItem::Unknown))) => {
                    self.unknown_events = self.unknown_events.saturating_add(1);
                    tracing::debug!(
                        target: "kcoder::knowledge_hub",
                        stream = %self.stream_id,
                        "ignored an unknown knowledge server stream event"
                    );
                    continue;
                }
                Ok(Ok(Some(UpstreamChatItem::Event { seq, event }))) => (seq, *event),
            };
            if seq <= self.last_seq {
                self.duplicate_events = self.duplicate_events.saturating_add(1);
                continue;
            }
            self.last_seq = seq;
            match &mut event {
                KnowledgeHubChatEvent::References { references } => {
                    self.fill_handles(references);
                }
                KnowledgeHubChatEvent::Interrupted {
                    unknown_events,
                    duplicate_events,
                    ..
                }
                | KnowledgeHubChatEvent::Complete {
                    unknown_events,
                    duplicate_events,
                    ..
                } => {
                    *unknown_events = self.unknown_events;
                    *duplicate_events = self.duplicate_events;
                    self.finished = true;
                }
                _ => {}
            }
            return Some(ChatStreamEvent { seq, event });
        }
        None
    }

    fn interrupt(&mut self, error: crate::SourceError) -> ChatStreamEvent {
        self.finished = true;
        ChatStreamEvent {
            seq: self.last_seq,
            event: KnowledgeHubChatEvent::Interrupted {
                error,
                unknown_events: self.unknown_events,
                duplicate_events: self.duplicate_events,
            },
        }
    }

    fn fill_handles(&self, references: &mut [KnowledgeHubChatReference]) {
        fill_reference_handles(&self.connection_id, &self.workspace_id, references);
    }
}

fn fill_reference_handles(
    connection_id: &str,
    workspace_id: &str,
    references: &mut [KnowledgeHubChatReference],
) {
    for reference in references {
        reference.citation_handle = handle(
            connection_id,
            workspace_id,
            &reference.kb_id,
            &reference.doc_id,
            &reference.chunk_id,
        );
    }
}

fn require_ids(ids: &[String], field: &'static str, max: usize) -> SourceResult<()> {
    if ids.len() > max {
        return Err(invalid_request(format!(
            "{field} must contain at most {max} identifiers"
        )));
    }
    ids.iter().try_for_each(|id| require_id(id, field))
}

impl KnowledgeHubService {
    pub async fn chat_sessions(
        &self,
        connection_id: &str,
        cursor: Option<String>,
        page_size: Option<u32>,
    ) -> SourceResult<Scoped<Page<KnowledgeHubChatSession>>> {
        self.browse(connection_id, move |auth: Authorized| -> OpFuture<_> {
            let cursor = cursor.clone();
            Box::pin(async move {
                auth.adapter
                    .chat_session_list(auth.scope(), cursor.as_deref(), page_size)
                    .await
            })
        })
        .await
    }

    pub async fn chat_session_create(
        &self,
        connection_id: &str,
        kb_ids: Vec<String>,
        title: Option<String>,
    ) -> SourceResult<Scoped<KnowledgeHubChatSession>> {
        if kb_ids.is_empty() {
            return Err(invalid_request("kbIds must contain 1-20 identifiers"));
        }
        require_ids(&kb_ids, "kbIds", 20)?;
        self.browse(connection_id, move |auth: Authorized| -> OpFuture<_> {
            let (kb_ids, title) = (kb_ids.clone(), title.clone());
            Box::pin(async move {
                auth.adapter
                    .chat_session_create(auth.scope(), title.as_deref(), &kb_ids)
                    .await
            })
        })
        .await
    }

    pub async fn chat_session_delete(
        &self,
        connection_id: &str,
        session_id: &str,
    ) -> SourceResult<Scoped<()>> {
        require_id(session_id, "sessionId")?;
        let session_id = session_id.to_owned();
        self.browse(connection_id, move |auth: Authorized| -> OpFuture<_> {
            let session_id = session_id.clone();
            Box::pin(async move {
                auth.adapter
                    .chat_session_delete(auth.scope(), &session_id)
                    .await
            })
        })
        .await
    }

    pub async fn chat_messages(
        &self,
        connection_id: &str,
        session_id: &str,
        before: Option<String>,
        page_size: Option<u32>,
    ) -> SourceResult<Scoped<Page<KnowledgeHubChatMessage>>> {
        require_id(session_id, "sessionId")?;
        if let Some(before) = &before {
            require_id(before, "before")?;
        }
        let session_id = session_id.to_owned();
        let mut scoped = self
            .browse(connection_id, move |auth: Authorized| -> OpFuture<_> {
                let (session_id, before) = (session_id.clone(), before.clone());
                Box::pin(async move {
                    auth.adapter
                        .chat_messages(auth.scope(), &session_id, before.as_deref(), page_size)
                        .await
                })
            })
            .await?;
        let workspace = scoped.workspace_id.clone().unwrap_or_default();
        for message in &mut scoped.value.items {
            fill_reference_handles(connection_id, &workspace, &mut message.references);
        }
        Ok(scoped)
    }

    /// Ask a question and return the answer stream, owned by `owner`. A 401 before the
    /// stream starts is refreshed once and retried once (the rejected request had no effect).
    pub async fn chat_start(
        &self,
        owner: &ChatOwner,
        connection_id: &str,
        session_id: &str,
        turn: ChatTurn,
    ) -> SourceResult<ChatStream> {
        require_id(connection_id, "connectionId")?;
        require_id(session_id, "sessionId")?;
        let query_chars = turn.query.trim().chars().count();
        if query_chars == 0 || turn.query.chars().count() > MAX_QUERY_CHARS {
            return Err(invalid_request("query must be 1-2000 characters"));
        }
        if let Some(id) = &turn.retry_message_id {
            require_id(id, "retryMessageId")?;
        }
        require_ids(&turn.kb_ids, "kbIds", 20)?;
        require_ids(&turn.doc_ids, "docIds", 100)?;
        let permit = self.chats.reserve(connection_id)?;
        let turn = Arc::new(turn);
        let session = session_id.to_owned();
        let scoped = self
            .browse(connection_id, move |auth: Authorized| -> OpFuture<_> {
                let (turn, session) = (turn.clone(), session.clone());
                Box::pin(async move {
                    if turn.retry_message_id.is_some() && !auth.retry_turn {
                        return Err(invalid_request(
                            "retryMessageId is not supported by this server",
                        ));
                    }
                    auth.adapter.chat_start(auth.scope(), &session, &turn).await
                })
            })
            .await?;
        self.chats.open(owner, scoped, session_id, permit, 0)
    }

    /// Attach to the session's active run, replaying events after `after_seq`. The result
    /// holds `None` when no run is active (read the messages instead).
    pub async fn chat_attach(
        &self,
        owner: &ChatOwner,
        connection_id: &str,
        session_id: &str,
        after_seq: u64,
    ) -> SourceResult<Scoped<Option<ChatStream>>> {
        require_id(connection_id, "connectionId")?;
        require_id(session_id, "sessionId")?;
        let permit = self.chats.reserve(connection_id)?;
        let session = session_id.to_owned();
        let scoped = self
            .browse(connection_id, move |auth: Authorized| -> OpFuture<_> {
                let session = session.clone();
                Box::pin(async move {
                    auth.adapter
                        .chat_attach(auth.scope(), &session, after_seq)
                        .await
                })
            })
            .await?;
        let Scoped {
            connection_id,
            workspace_id,
            connection_revision,
            value,
        } = scoped;
        let stream = match value {
            Some(source) => Some(self.chats.open(
                owner,
                Scoped {
                    connection_id: connection_id.clone(),
                    workspace_id: workspace_id.clone(),
                    connection_revision,
                    value: source,
                },
                session_id,
                permit,
                after_seq,
            )?),
            None => None,
        };
        Ok(Scoped {
            connection_id,
            workspace_id,
            connection_revision,
            value: stream,
        })
    }

    /// Cancel the run behind a stream `owner` holds. The stream itself ends with the server's
    /// `complete` event (`finishReason: cancelled`).
    pub async fn chat_stop(&self, owner: &ChatOwner, stream_id: &str) -> SourceResult<bool> {
        require_id(stream_id, "streamId")?;
        let (connection_id, workspace_id, session_id) = self
            .chats
            .owned(owner, stream_id)
            .ok_or_else(stream_not_found)?;
        let (_, stopped) = self
            .sessions
            .call(
                &connection_id,
                Some(workspace_id),
                move |auth: Authorized| -> OpFuture<_> {
                    let session_id = session_id.clone();
                    Box::pin(async move { auth.adapter.chat_stop(auth.scope(), &session_id).await })
                },
            )
            .await?;
        Ok(stopped)
    }

    /// Close a stream `owner` holds without stopping its run. `false` when there is none.
    pub fn chat_detach(&self, owner: &ChatOwner, stream_id: &str) -> bool {
        self.chats.detach(owner, stream_id)
    }

    /// Streams currently open on this service, for diagnostics and tests.
    pub fn open_chat_streams(&self) -> usize {
        self.chats.open_streams()
    }
}
