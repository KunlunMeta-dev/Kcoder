//! Private sealed-ballot persistence and its reconciliation with accepted public receipts.
//!
//! This is a synchronous primitive for the trusted group coordinator. Run it on a bounded
//! blocking worker owned by the host. It calls no Provider, starts and settles no call, and
//! never touches the public event log: it only reads it.
//!
//! # Layout
//!
//! ```text
//! <session dir>/group/ballots/       0700, published complete by `create`
//!   store.json                       versioned manifest, immutable once published
//!   store.lock                       cross-process lock; it is never removed
//!   records/                         0700
//!     <sha256(ref)>.ballot           one immutable record, 0600
//!     <sha256(ref)>.retained-<k>     an earlier copy of the same record, 1 <= k <= 8
//!     .<sha256(ref)>.ballot.*.tmp    a publication's staging file; may survive a crash
//! ```
//!
//! Every name is fixed here. A reference is opaque data: only the SHA-256 of the reference
//! reaches a path, never the reference itself, a call, member or decision identifier, and never
//! a hash of vote content. An old `group/ballots.jsonl` is preserved and blocks this store
//! outright, at creation, at open and on every later check. It is never read, adopted, migrated
//! or ignored, because nothing here can say what it contains.
//!
//! # What makes a vote
//!
//! The store holds immutable private content; public accepted receipts and append-only public
//! history decide what counts. A private record alone is an orphan, not an accepted vote. A
//! vote is accepted only by a committed `CallSettled` whose `BallotsSealed` submission carries
//! its receipt. That settlement is the caller's own single durable event, written after every
//! record it mentions has an authoritative write receipt. Orphans are kept and never counted:
//! a failed call's orphan does not reserve its member's slot for a later call, and listing a
//! directory is never evidence of anything, so no operation here lists one.
//!
//! # Publication
//!
//! A first write is a no-replace publication: a temporary file is written and synchronized, the
//! final name is linked to it, and the directory is synchronized.
//! [`GroupBallotWriteOutcome::Written`] then also requires the name to read back as the same
//! single-link private file with exactly those bytes, and the store to still match its bound
//! objects.
//!
//! A lost reply or a failed sync is not an absent vote, and reading the file proves nothing:
//! after a writeback failure the kernel may mark pages clean, so a later sync can succeed
//! without writing them. Sealing identical content again therefore never adopts the existing
//! file. It writes the same validated bytes to a fresh file, synchronizes it, moves the actual
//! prior entry to a free `.retained-<k>` slot, validates it there, and publishes without
//! replacing, for [`GroupBallotWriteOutcome::Reestablished`]. Content that differs under a
//! reference is a [`GroupBallotWriteOutcome::Conflict`], and an entry that is unsafe, foreign or
//! undecodable is [`GroupBallotWriteOutcome::Unresolved`]. Neither is ever replaced.
//!
//! A process can die between the two renames of a re-publication, leaving the reference with no
//! named entry. A retained slot is found by exact probe, so reads still resolve such a record,
//! and sealing again publishes it back under its name.
//!
//! # Artifacts with no owner yet
//!
//! Nothing here deletes anything. Retained copies stay, up to eight per reference; once those
//! are used the answer is `RetentionExhausted`. A process that dies can leave a `.tmp` staging
//! file, and one that dies between the link and the unlink leaves it as a hard link to the
//! record. That record then has two links, reads as unsafe, and stays
//! [`GroupBallotUnresolvedReason::UnsafeEntry`]: the temporary name cannot be derived, and a
//! guess must not remove a link. Normally that reference never had a receipt, so its call can
//! be retried under a new reference. If it did, because this second death followed one inside
//! a re-publication, preparing fails explicitly and the record stays on disk for a person to
//! look at. An interrupted `create` leaves `.ballots-create-*`, which is not adopted. There is
//! no lifecycle GC for any of these; session deletion removes the whole `group` tree, and
//! reclaiming them earlier belongs to explicitly owned lifecycle work.
//!
//! # Batches
//!
//! A batch is not atomic. Every request is validated in full before the first write, and the
//! batch stops at the first reference without an authoritative answer, marking the rest
//! `NotAttempted`. The report gives exact per-reference results, and receipts exist only when
//! the whole batch is ready, so a partial batch cannot produce a public settlement.
//!
//! # Public facts
//!
//! [`GroupBallotCoordinator`] owns a [`super::GroupProjectionReader`] of this same session and
//! room and refreshes it incrementally. It takes no room snapshot and no projection from a
//! caller. The reader opens the session on its own, so at construction and before every
//! refresh the store id and pinned log identity it actually holds are compared with the private
//! side's. Matching room ids prove nothing, and neither do two live namespace checks, which
//! pass at different moments if the namespace goes from A to B and back. The comparison pairs
//! two held handles without I/O; it caches no verdict, and the live checks all still run. A new
//! seal needs a complete projection with nothing unresolved, the actual pending
//! `CallStarted`, its open round and frozen snapshot, the frozen roster, and the pinned
//! decision revisions; a ranked ballot must be a full permutation of the pinned options. The
//! model selects none of the identities this relies on.
//!
//! Sealing checks the source, publishes, and checks again. If the phase, charter, roster, call
//! or decision changed, the report says so, no receipt is issued, and what was written stays as
//! an orphan. An unrelated row in between is fine. Passing this check is not acceptance, and it
//! cannot hold past the return: the settlement must still fold.
//!
//! [`GroupBallotCoordinator::prepare_accepted_ballots`] loads only references held by confirmed
//! successful settlements of the requested open round, and verifies each record against its
//! receipt and the frozen round. A missing, mismatching, unsupported, stale or ambiguous record
//! fails the whole call, and is never reported as an abstention or a missing response. Voided
//! and revealed rounds cannot be prepared. Orphans, unsettled or failed calls and unconfirmed
//! public suffixes never enter the set, because none of them has a confirmed receipt.
//!
//! A receipt in the understood rows is a historical fact, and later rows can still void its
//! round. While the public log holds unsupported rows or anything unsettled,
//! [`GroupBallotCoordinator::reconcile_record`] therefore answers
//! [`GroupBallotReconciliation::AcceptedUnconfirmed`], which keeps the receipt without claiming
//! it counts now, and preparing and sealing are refused, so no retry can duplicate the vote.
//!
//! # Locks
//!
//! The order is the public log's lease before the private lock, never the reverse. Sealing does
//! not nest them: the public shared lease covers each source check, and the private exclusive
//! lock covers the writes between them, so a slow sync cannot stall a public writer. Reads
//! nest them to see one stable public prefix. Everything is released before these methods
//! return, so the caller can append its settlement, and no Provider or network work happens
//! under either lock. A lease stabilizes source facts for its duration; it is not authorization
//! and caches none.
//!
//! # Cost
//!
//! A warm exact lookup is a path-depth identity walk, one small manifest read, the bounded
//! public poll and one record read. It hashes only the reference, reads no public row when the
//! log has not moved, and does not depend on how many records exist. A new handle pays one cold
//! public scan and folds from the first row at its first operation, so keep it open.
//!
//! # Privacy and authorization
//!
//! Errors, `Debug` output, reports and public receipts hold identifiers, positions and fixed
//! reasons: no choice, ranking, reason, abstention status or content digest. `recordSha256`
//! exists only inside the private file. No public event, status, history or model-facing API
//! here returns a record. Prepared records go only to the trusted coordinator, and
//! [`GroupPreparedBallots`] has no conversion into anything public. Sealing and
//! [`GroupBallotCoordinator::reconcile_record`] say whether a candidate equals what is stored,
//! which would let anyone choosing candidates test guesses, so neither may be exposed to a
//! member or client.
//!
//! A path, handle, lease or receipt grants nothing. These checks are not Native authorization:
//! future host admission must still authorize every operation. No product endpoint or model
//! tool reaches this code yet, and complete ballot confidentiality across endpoints that do not
//! exist cannot be claimed here. The session's owning user can read these files; the 0600 mode
//! and envelope binding are a boundary against other accounts and against mix-ups, and
//! the member sandbox that must keep a forked member out of them is separate, unfinished work.
//!
//! # Failure evidence
//!
//! This reasons about failures reported to this code. It cannot detect storage that reports
//! success falsely. The tests inject failures and kill real child processes at these
//! boundaries in user space, which keeps the page cache, so they are not evidence about
//! physical I/O errors or power loss.
mod coordinator;
mod envelope;
mod fault;
mod model;
mod publish;
mod store;
#[cfg(test)]
mod tests;
mod validate;

pub use coordinator::GroupBallotCoordinator;
pub use model::*;

/// Largest record file in bytes, envelope included. The plan caps a whole ballot call at 2,048
/// output tokens, so one vote and its reason are far below this. Serializing stops at the
/// limit, and reading never allocates past it. This bounds one record only: whether a round's
/// `BallotsRevealed` fits one public row is for the code that builds that row to check.
pub const MAX_GROUP_BALLOT_RECORD_BYTES: usize = 64 * 1024;

/// Retained copies kept for one reference. Each costs one re-publication, which only a retry
/// after a lost answer causes, so reaching this means something keeps failing.
pub const MAX_RETAINED_BALLOT_COPIES: u32 = 8;
