//! Durable group-chat event log for one caller-owned, already existing session directory,
//! and the deterministic projection of its confirmed rows (see [`GroupProjection`]).
//!
//! This is a synchronous primitive. Run it on a bounded blocking worker owned by the host.
//! It does not create sessions, broadcast events or call Providers.
//!
//! # Layout
//!
//! ```text
//! <session dir>/group/          0700, published complete by `GroupEventLog::create`
//!   events.jsonl                row bytes, one schema-v1 JSON object per line
//!   events.commit               the durable committed prefix: sequence, length, chain digest
//!   events.intent               present only while an append is open; retains its exact row
//!   events.lock                 cross-process lock; it is never removed
//!   recovery/tail-*.bin         exact bytes of fragments removed by tail repair
//!   ballots/                    private sealed ballots; see [`GroupBallotCoordinator`]
//! ```
//!
//! The names are fixed here; no caller or model selects a path. The session directory is
//! not owned by this store and normally has mode 0755, so it must be owned by the effective
//! user and not writable by group or others. Everything below it must be private. Control
//! records bind the log's file identity, so a store copied to another file fails closed.
//!
//! # What "committed" means
//!
//! A newline proves nothing. The confirmed prefix is what `events.commit` names, and while
//! `events.intent` exists it is that intent's baseline instead. Bytes beyond it, complete or
//! not, are reported separately and never returned as history. A missing or invalid control
//! record is an error, never "everything complete is committed". A new store starts from an
//! explicit zero prefix.
//!
//! One append, under the exclusive lock:
//!
//! 1. Publish the intent durably: baseline, identity and the exact row. On failure, stop.
//! 2. Write the row and newline at the baseline length.
//! 3. Sync the log.
//! 4. Publish the checkpoint durably. This is the commit point.
//! 5. Remove the intent, which confirms the checkpoint to readers.
//! 6. Return the receipt.
//!
//! Identities are checked again before steps 2, 4 and 5. Each record is published by atomic
//! replacement with file and directory syncs. An append costs about six syncs; its latency
//! and the event rate it can sustain have not been measured. Death at any step leaves
//! evidence: no intent means no log byte, and an intent blocks all writers until settled.
//!
//! # Reconciling
//!
//! [`GroupEventLog::reconcile`] answers from that evidence. It never syncs bytes that are
//! already there and calls the result committed: after a writeback failure the kernel may
//! mark pages clean, so a later sync can succeed without writing them. Evidence is used in
//! one of two ways. A complete row held by its intent is written again from the intent's
//! authenticated bytes, over the identical bytes at its own offset, and that new write is
//! synchronized and read back before the checkpoint is published. A checkpoint that is
//! visible while its intent remains is published again, for the same reason, before the
//! intent goes. If the evidence does not authenticate, or any of these steps fails, the
//! answer is [`GroupReconciliation::Unresolved`] and mutation stays blocked.
//!
//! This reasons about failures reported to this code. It cannot detect storage that reports
//! success falsely, and the tests inject failures at these boundaries in user space; they
//! are not evidence about physical I/O errors or power loss. A complete but garbled line
//! beyond the prefix, as power loss could leave, stops the store from opening at all: that
//! fails closed, and nothing here repairs it.
//!
//! # Outcomes
//!
//! - [`GroupAppendOutcome::Committed`] and [`GroupAppendOutcome::AlreadyCommitted`] are
//!   authoritative: the row is in the durable committed prefix with exactly those bytes.
//! - [`GroupAppendOutcome::Rejected`] is a confirmed non-write and left the prefix alone.
//! - [`GroupAppendOutcome::IntentUnconfirmed`] means no log byte was attempted, and the
//!   intent record may or may not be visible.
//! - [`GroupAppendOutcome::Uncertain`] means bytes may have reached the log, and the row may
//!   already be committed. Nothing is rolled back. Reconcile the same identity.
//!
//! `Err` is never a claim that nothing changed. From `append` it means no log byte was
//! attempted, though settling an earlier intent may have changed control records. From
//! `reconcile` it leaves the outcome open and may follow a rewrite of identical bytes. From
//! `repair_tail` it means the fragment was not removed, though its artifact may exist.
//!
//! # Tail repair
//!
//! [`GroupEventLog::repair_tail`] removes only a final fragment without a newline, after
//! saving its exact bytes durably. It never removes complete rows, however unconfirmed, and
//! it leaves the checkpoint and any intent as they are: a fragment was never committed, so
//! the prefix is the same before, during and after. If a crash brings a removed fragment
//! back, it is reported as a fragment again. After repair, reconcile settles the intent.
//! Complete rows beyond the prefix that no intent explains have no recovery here: they did
//! not come from this protocol, and they keep mutation blocked until someone looks.
//!
//! An artifact proves the bytes were preserved, not that they left the log. Only
//! [`GroupTailRepairOutcome::Repaired`] rests on a truncation and sync made by that call.
//! Repeating a request after the fragment is gone gives
//! [`GroupTailRepairOutcome::RemovalObserved`], which claims no durability, and only at the
//! same revision with the log ending where the fragment began. Anything else is rejected.
//!
//! # Creation
//!
//! [`GroupEventLog::create`] stages a whole store in a uniquely named `.group-create-*`
//! directory and publishes it with one no-replace rename. A failed or interrupted attempt,
//! including losing the race for `group`, leaves that directory behind. Nothing adopts it
//! and nothing here removes it, because a removal by path could hit whatever replaced the
//! namespace. Reclaiming it belongs to explicitly owned session lifecycle work.
//!
//! # Concurrency and cost
//!
//! Writers hold `events.lock` exclusively; readers hold it shared, on the file that already
//! exists, so they never see a checkpoint, an intent and a length from different moments of
//! an append, and `Busy` is a normal answer while a writer is mid-append. The lock is
//! advisory and every writer must use this API. The shared lease needs write access to the
//! lock file, because `try_existing_portable_lock` opens it read-write.
//!
//! A cold open scans the committed prefix once and verifies its chain digest, which catches
//! any edit of it. A warm poll costs a path-depth identity walk and two small control reads,
//! and reads no log bytes when nothing moved. It trusts the prefix it validated: rewriting
//! held bytes in place at the same length is not detected until a cold open. Any identity or
//! size regression makes a handle stale, including a legitimate repair by another handle;
//! such a handle must be reopened.
//!
//! # Authorization
//!
//! A path, handle or receipt grants nothing: no Native execution, ballot reveal, retention
//! deletion or group admission. Only known current-schema public envelopes can be appended;
//! there is deliberately no raw-bytes entry point, so a private ballot row has no route into
//! this log. Session leases, lifecycle and activity age are the host's responsibility.
mod ballots;
mod binding;
mod control;
mod deletion;
mod fault;
mod lease;
mod log;
mod model;
mod process;
mod projection;
mod recovery;
mod scan;
#[cfg(all(test, unix))]
mod tests;

pub use ballots::*;
pub use deletion::{GroupRoomDeleteOutcome, GroupRoomDeletionError, delete_terminal_group_room};
pub use lease::GroupSessionLease;
mod workspace_lease;
pub use log::{GroupEventLog, GroupEventLogReader};
pub use model::*;
pub use process::{GroupCallProcessPage, GroupCallProcessWriter};
pub use projection::*;
pub use workspace_lease::GroupWorkspaceLease;

/// Largest row in bytes, without its newline. A row must fit one 2 MiB app-server frame
/// with room for the wrapping notification; the largest planned content is a charter of
/// 40,000 characters, or a plan with verified excerpts, far below this. Reading never
/// allocates more than this for a row, and a longer row is reported, not truncated.
pub const MAX_GROUP_EVENT_BYTES: usize = 1024 * 1024;

/// Most rows returned by one read, so a page is bounded by this times the row limit.
pub const MAX_GROUP_LOG_PAGE_ROWS: usize = 256;
