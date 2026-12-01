//! Per-connection public events, driven by the original actor's confirmed watermark.

use super::*;
use kcoder_app_protocol::group_chat::{GroupChatEventParams, GroupChatGatewayEventParams};
use kcoder_state::group_chat::{GroupLogError, GroupProjectionRefreshError};
use tokio::{sync::watch, task::JoinHandle};

static EVENT_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(128);
const BUSY_RETRY: Duration = Duration::from_millis(15);

#[derive(Default)]
pub(in crate::app_server) struct GroupEventSlot(Option<OwnedFeed>);

impl std::fmt::Debug for GroupEventSlot {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("GroupEventSlot")
    }
}

struct OwnedFeed {
    room: GroupRoomId,
    sequence: watch::Receiver<u64>,
    stop: CancellationToken,
    worker: Option<JoinHandle<()>>,
}

impl Drop for OwnedFeed {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

pub(super) struct EventSubscription {
    pub room: GroupRoomId,
    pub after: u64,
    pub sequence: Option<watch::Receiver<u64>>,
    pub root: PathBuf,
    pub audience: Audience,
}

#[derive(Clone, Copy)]
pub(super) enum Audience {
    Direct,
    Gateway(u64),
}

impl GroupEventSlot {
    /// A live feed proves an attachment to this exact actor channel for this connection.
    /// This retains a resource identity, never a Native authorization result.
    pub(super) async fn reuse_or_attach(
        &self,
        room: &str,
        current: Option<watch::Receiver<u64>>,
        attach: impl std::future::Future<Output = Option<watch::Receiver<u64>>>,
    ) -> (Option<watch::Receiver<u64>>, bool) {
        if let Some(sequence) = current.filter(|sequence| {
            sequence.has_changed().is_ok()
                && self.0.as_ref().is_some_and(|feed| {
                    feed.room.as_str() == room
                        && !feed.stop.is_cancelled()
                        && feed
                            .worker
                            .as_ref()
                            .is_some_and(|worker| !worker.is_finished())
                        && feed.sequence.same_channel(sequence)
                })
        }) {
            return (Some(sequence), true);
        }
        (attach.await, false)
    }

    pub(in crate::app_server) async fn close(&mut self) {
        if let Some(mut feed) = self.0.take() {
            feed.stop.cancel();
            if let Some(worker) = feed.worker.take() {
                let _ = worker.await;
            }
        }
    }

    pub(super) async fn update(
        &mut self,
        subscription: EventSubscription,
        native: &NativeIntegrationContext,
        outbound: &mpsc::Sender<Value>,
        lifetime: &CancellationToken,
    ) {
        if self.0.as_ref().is_some_and(|feed| {
            feed.room == subscription.room
                && feed
                    .worker
                    .as_ref()
                    .is_some_and(|worker| !worker.is_finished())
                && subscription
                    .sequence
                    .as_ref()
                    .is_none_or(|sequence| feed.sequence.same_channel(sequence))
        }) {
            // A read of the same room keeps its warm reader. An ended actor's
            // original feed can still deliver its last confirmed events.
            return;
        }
        self.close().await;
        let Some(sequence) = subscription.sequence else {
            return;
        };
        let Ok(permit) = EVENT_WORKERS.try_acquire() else {
            return;
        };
        let Ok(native) = native.recapture_for_owned_service() else {
            return;
        };
        let stop = lifetime.child_token();
        let worker_stop = stop.clone();
        let worker_sequence = sequence.clone();
        let room = subscription.room;
        let worker_room = room.clone();
        let outbound = outbound.clone();
        let handle = tokio::runtime::Handle::current();
        let worker = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let source = EventSource {
                root: subscription.root,
                room: worker_room,
                native,
                audience: subscription.audience,
            };
            let _ = handle.block_on(follow(
                source,
                subscription.after,
                worker_sequence,
                worker_stop,
                outbound,
            ));
        });
        self.0 = Some(OwnedFeed {
            room,
            sequence,
            stop,
            worker: Some(worker),
        });
    }
}

struct EventSource {
    root: PathBuf,
    room: GroupRoomId,
    native: NativeIntegrationContext,
    audience: Audience,
}

async fn follow(
    source: EventSource,
    mut cursor: u64,
    mut watermark: watch::Receiver<u64>,
    stop: CancellationToken,
    outbound: mpsc::Sender<Value>,
) -> Result<()> {
    let path = kcoder_state::session_dir_path(&source.root, source.room.as_str());
    let mut reader = None;
    loop {
        if stop.is_cancelled() {
            return Ok(());
        }
        let observed = *watermark.borrow_and_update();
        if cursor >= observed {
            tokio::select! {
                biased;
                _ = stop.cancelled() => return Ok(()),
                result = watermark.changed() => if result.is_err() { return Ok(()) },
            }
            continue;
        }
        bind_history_owner(&source.root, &source.native, false)?;
        if reader.is_none() {
            match GroupProjectionReader::open(&path, source.room.clone()) {
                Ok(opened) => reader = Some(opened),
                Err(GroupProjectionRefreshError::Log(GroupLogError::Busy)) => {
                    if retry(&stop).await {
                        continue;
                    } else {
                        return Ok(());
                    }
                }
                Err(error) => return Err(error.into()),
            }
        }
        let reader = reader.as_mut().expect("confirmed event reader selected");
        match reader.refresh() {
            Ok(_) => {}
            Err(GroupProjectionRefreshError::Log(GroupLogError::Busy)) => {
                if retry(&stop).await {
                    continue;
                } else {
                    return Ok(());
                }
            }
            Err(error) => return Err(error.into()),
        }
        let public = match reader.projection().completeness() {
            GroupProjectionCompleteness::Complete => observed,
            GroupProjectionCompleteness::Incomplete(freeze) => observed.min(freeze.first_sequence),
        };
        if cursor >= public {
            return Ok(());
        }
        let limit = usize::try_from(public - cursor)
            .unwrap_or(usize::MAX)
            .min(GROUP_CHAT_READ_MAX_EVENTS);
        let events = match reader.read_confirmed_events(cursor, limit) {
            Ok(events) => events,
            Err(GroupProjectionRefreshError::Log(GroupLogError::Busy)) => {
                if retry(&stop).await {
                    continue;
                } else {
                    return Ok(());
                }
            }
            Err(error) => return Err(error.into()),
        };
        ensure!(
            !events.is_empty(),
            "published group watermark is unavailable"
        );
        for event in events {
            let sequence = event.sequence();
            let params = GroupChatEventParams {
                room_id: source.room.clone(),
                event,
            };
            let permit = tokio::select! {
                biased;
                _ = stop.cancelled() => return Ok(()),
                permit = outbound.reserve() => permit?,
            };
            source.native.verify()?;
            if stop.is_cancelled() {
                return Ok(());
            }
            let frame = match source.audience {
                Audience::Direct => {
                    notification(method::GROUP_CHAT_EVENT, serde_json::to_value(params)?)
                }
                Audience::Gateway(peer_id) => notification(
                    method::GROUP_CHAT_GATEWAY_EVENT,
                    serde_json::to_value(GroupChatGatewayEventParams {
                        peer_id,
                        notification: params,
                    })?,
                ),
            };
            permit.send(frame);
            cursor = sequence;
        }
    }
}

async fn retry(stop: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        _ = stop.cancelled() => false,
        _ = tokio::time::sleep(BUSY_RETRY) => true,
    }
}

#[cfg(test)]
mod retained_reader_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn active_feed(room: &str, sequence: watch::Receiver<u64>) -> GroupEventSlot {
        let stop = CancellationToken::new();
        let worker_stop = stop.clone();
        GroupEventSlot(Some(OwnedFeed {
            room: GroupRoomId::new(room),
            sequence,
            stop,
            worker: Some(tokio::spawn(async move { worker_stop.cancelled().await })),
        }))
    }

    #[tokio::test]
    async fn warm_reads_retain_one_attachment_but_actor_or_room_changes_attach_again() {
        let (sender, receiver) = watch::channel(1);
        let calls = AtomicUsize::new(0);
        let mut slot = GroupEventSlot::default();
        let (first, retained) = slot
            .reuse_or_attach("room-a", Some(receiver.clone()), async {
                calls.fetch_add(1, Ordering::SeqCst);
                Some(receiver.clone())
            })
            .await;
        assert!(!retained);
        slot = active_feed("room-a", first.unwrap());
        for value in 2..18 {
            sender.send(value).unwrap();
            let (read, retained) = slot
                .reuse_or_attach("room-a", Some(receiver.clone()), async {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Some(receiver.clone())
                })
                .await;
            assert!(retained);
            assert!(read.unwrap().same_channel(&receiver));
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "warm reads perform no actor command"
        );
        let (_, retained) = slot
            .reuse_or_attach("room-b", Some(receiver.clone()), async {
                calls.fetch_add(1, Ordering::SeqCst);
                Some(receiver.clone())
            })
            .await;
        assert!(!retained);
        let (_replacement_sender, replacement) = watch::channel(17);
        let (_, retained) = slot
            .reuse_or_attach("room-a", Some(replacement.clone()), async {
                calls.fetch_add(1, Ordering::SeqCst);
                Some(replacement)
            })
            .await;
        assert!(!retained, "equal watermarks do not identify the same actor");
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        slot.close().await;
    }

    #[tokio::test]
    async fn cancelled_finished_closed_or_unowned_readers_never_reuse_an_attachment() {
        let (sender, receiver) = watch::channel(1);
        let calls = AtomicUsize::new(0);
        let mut slot = active_feed("room-a", receiver.clone());
        let (_, retained) = slot
            .reuse_or_attach("room-a", None, async {
                calls.fetch_add(1, Ordering::SeqCst);
                None
            })
            .await;
        assert!(
            !retained,
            "the current runtime must independently identify its reader"
        );
        slot.0.as_ref().unwrap().stop.cancel();
        let (_, retained) = slot
            .reuse_or_attach("room-a", Some(receiver.clone()), async {
                calls.fetch_add(1, Ordering::SeqCst);
                None
            })
            .await;
        assert!(!retained);
        slot.close().await;

        slot = active_feed("room-a", receiver.clone());
        slot.0.as_mut().unwrap().worker.as_ref().unwrap().abort();
        tokio::time::timeout(Duration::from_secs(1), async {
            while !slot
                .0
                .as_ref()
                .unwrap()
                .worker
                .as_ref()
                .unwrap()
                .is_finished()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let (_, retained) = slot
            .reuse_or_attach("room-a", Some(receiver.clone()), async {
                calls.fetch_add(1, Ordering::SeqCst);
                None
            })
            .await;
        assert!(!retained);
        slot.close().await;

        slot = active_feed("room-a", receiver.clone());
        drop(sender);
        let (_, retained) = slot
            .reuse_or_attach("room-a", Some(receiver), async {
                calls.fetch_add(1, Ordering::SeqCst);
                None
            })
            .await;
        assert!(!retained);
        assert_eq!(calls.load(Ordering::SeqCst), 4);
        slot.close().await;
    }
}
