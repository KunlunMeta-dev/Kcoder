//! Bounded, incremental reading of `events.jsonl`.
//!
//! The index covers the confirmed prefix only, one span per row and never any row content.
//! It advances exactly to the target a control record names, and the chain digest must then
//! match. Everything after that is the suffix: complete rows there still decode strictly and
//! continue the sequence, but a newline does not make them committed. Only bytes after the
//! last newline can be an incomplete tail.
use super::control::CommitPrefix;
use super::model::{
    GroupIncompleteTail, GroupLogCompatibility, GroupLogError, GroupLogIoCounters, GroupLogRow,
    GroupRecordProblem, GroupUnconfirmedSuffix, io_storage, sha256_hex,
};
use super::{MAX_GROUP_EVENT_BYTES, MAX_GROUP_LOG_PAGE_ROWS};
use kcoder_types::group_chat::{GroupEventCompatibility, GroupEventEnvelope};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

const READ_BUFFER_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy)]
struct RowSpan {
    offset: u64,
    length: u32,
}

/// Counts unsupported rows. The committed prefix and the suffix keep separate tallies
/// because the suffix is rescanned.
#[derive(Clone, Copy, Default)]
struct Unsupported {
    first_sequence: Option<u64>,
    unknown_kinds: u64,
    future_versions: u64,
}

impl Unsupported {
    fn record(&mut self, sequence: u64, compatibility: GroupEventCompatibility) {
        match compatibility {
            GroupEventCompatibility::Known => return,
            GroupEventCompatibility::UnknownKind => self.unknown_kinds += 1,
            GroupEventCompatibility::FutureSchemaVersion => self.future_versions += 1,
        }
        self.first_sequence.get_or_insert(sequence);
    }
}

#[derive(Default)]
struct Suffix {
    rows: u64,
    length: u64,
    unsupported: Unsupported,
    tail: Option<GroupIncompleteTail>,
}

pub(super) struct LogIndex {
    rows: Vec<RowSpan>,
    prefix: CommitPrefix,
    observed_size: u64,
    unsupported: Unsupported,
    suffix: Suffix,
}

fn decode_row(offset: u64, bytes: &[u8]) -> Result<GroupEventEnvelope, GroupLogError> {
    // serde_json's own messages can quote input, so only the category survives.
    serde_json::from_slice::<GroupEventEnvelope>(bytes).map_err(|error| {
        let problem = if error.is_data() {
            GroupRecordProblem::InvalidEvent
        } else {
            GroupRecordProblem::Syntax
        };
        GroupLogError::CorruptRecord {
            offset,
            length: bytes.len() as u64,
            problem,
        }
    })
}

fn decode_next(
    offset: u64,
    bytes: &[u8],
    expected: u64,
) -> Result<GroupEventEnvelope, GroupLogError> {
    let envelope = decode_row(offset, bytes)?;
    if envelope.sequence() != expected {
        return Err(GroupLogError::SequenceBreak {
            offset,
            expected,
            found: envelope.sequence(),
        });
    }
    Ok(envelope)
}

fn seek(file: &File, offset: u64) -> Result<(), GroupLogError> {
    let mut cursor = file;
    cursor
        .seek(SeekFrom::Start(offset))
        .map(drop)
        .map_err(io_storage("seek event log"))
}

fn stale(reason: &'static str) -> GroupLogError {
    GroupLogError::Stale { reason }
}

impl LogIndex {
    pub(super) fn new() -> Self {
        Self {
            rows: Vec::new(),
            prefix: CommitPrefix::genesis(),
            observed_size: 0,
            unsupported: Unsupported::default(),
            suffix: Suffix::default(),
        }
    }

    pub(super) fn prefix(&self) -> &CommitPrefix {
        &self.prefix
    }

    pub(super) fn last_sequence(&self) -> u64 {
        self.prefix.sequence
    }

    pub(super) fn committed_length(&self) -> u64 {
        self.prefix.length
    }

    pub(super) fn tail(&self) -> Option<&GroupIncompleteTail> {
        self.suffix.tail.as_ref()
    }

    pub(super) fn unconfirmed_suffix(&self) -> Option<GroupUnconfirmedSuffix> {
        (self.suffix.rows > 0).then_some(GroupUnconfirmedSuffix {
            offset: self.prefix.length,
            length: self.suffix.length,
            rows: self.suffix.rows,
        })
    }

    /// Unsupported rows forbid mutation wherever they are, committed or not.
    pub(super) fn compatibility(&self) -> GroupLogCompatibility {
        let (committed, suffix) = (self.unsupported, self.suffix.unsupported);
        match committed.first_sequence.or(suffix.first_sequence) {
            None => GroupLogCompatibility::Writable,
            Some(first_sequence) => GroupLogCompatibility::ReadOnly {
                first_sequence,
                unknown_kinds: committed.unknown_kinds + suffix.unknown_kinds,
                future_versions: committed.future_versions + suffix.future_versions,
            },
        }
    }

    /// Advances to `target` and reexamines the suffix if anything moved. Unchanged control
    /// records and an unchanged length cost no log read, unless `rescan_suffix` asks a lock
    /// holder to look at existing suffix bytes again. Returns the rows confirmed now.
    pub(super) fn advance(
        &mut self,
        file: &File,
        target: &CommitPrefix,
        size: u64,
        rescan_suffix: bool,
        counters: &mut GroupLogIoCounters,
    ) -> Result<u64, GroupLogError> {
        if size < self.observed_size {
            return Err(stale("event log length regressed"));
        }
        if target.sequence < self.prefix.sequence {
            return Err(stale("committed prefix regressed"));
        }
        if target.sequence == self.prefix.sequence && *target != self.prefix {
            return Err(GroupLogError::CommitMismatch(
                "committed prefix does not match its checkpoint",
            ));
        }
        if size < target.length {
            return Err(GroupLogError::CommitMismatch(
                "the log is shorter than its committed prefix",
            ));
        }
        let new_rows = target.sequence - self.prefix.sequence;
        if new_rows > 0 {
            if target.length <= self.prefix.length {
                return Err(GroupLogError::CommitMismatch(
                    "a later committed prefix must be longer",
                ));
            }
            self.read_committed(file, target, counters)?;
        }
        let suffix_exists = self.suffix.rows > 0 || self.suffix.tail.is_some();
        if new_rows > 0 || size != self.observed_size || (rescan_suffix && suffix_exists) {
            self.scan_suffix(file, size, counters)?;
        }
        self.observed_size = size;
        Ok(new_rows)
    }

    fn read_committed(
        &mut self,
        file: &File,
        target: &CommitPrefix,
        counters: &mut GroupLogIoCounters,
    ) -> Result<(), GroupLogError> {
        if self.prefix.length == 0 {
            counters.full_scans += 1;
        }
        seek(file, self.prefix.length)?;
        let mut reader = BufReader::with_capacity(
            READ_BUFFER_BYTES,
            file.take(target.length - self.prefix.length),
        );
        let mut line = Vec::new();
        while self.prefix.length < target.length {
            line.clear();
            let offset = self.prefix.length;
            if !read_line(&mut reader, &mut line, offset, counters)? {
                return Err(GroupLogError::CommitMismatch(
                    "the committed prefix ends inside a row",
                ));
            }
            let next = self
                .prefix
                .next(&line)
                .ok_or(GroupLogError::CommitMismatch(
                    "the committed prefix overflows",
                ))?;
            let envelope = decode_next(offset, &line, next.sequence)?;
            self.unsupported
                .record(next.sequence, envelope.compatibility());
            self.push_row(offset, line.len(), next);
        }
        if self.prefix != *target {
            return Err(GroupLogError::CommitMismatch(
                "committed prefix does not match its checkpoint",
            ));
        }
        Ok(())
    }

    fn push_row(&mut self, offset: u64, length: usize, prefix: CommitPrefix) {
        self.rows.push(RowSpan {
            offset,
            length: length as u32,
        });
        self.prefix = prefix;
    }

    /// The sequence `rows` places after the confirmed prefix.
    fn sequence_after(&self, rows: u64) -> Result<u64, GroupLogError> {
        self.prefix
            .sequence
            .checked_add(rows)
            .and_then(|sequence| sequence.checked_add(1))
            .ok_or(GroupLogError::CommitMismatch("the sequence overflows"))
    }

    fn scan_suffix(
        &mut self,
        file: &File,
        size: u64,
        counters: &mut GroupLogIoCounters,
    ) -> Result<(), GroupLogError> {
        seek(file, self.prefix.length)?;
        let mut reader =
            BufReader::with_capacity(READ_BUFFER_BYTES, file.take(size - self.prefix.length));
        let mut suffix = Suffix::default();
        let mut line = Vec::new();
        loop {
            line.clear();
            // Both terms measure bytes actually read from this file, within `size`.
            let offset = self.prefix.length + suffix.length;
            if !read_line(&mut reader, &mut line, offset, counters)? {
                suffix.tail = (!line.is_empty()).then(|| GroupIncompleteTail {
                    offset,
                    length: line.len() as u64,
                    sha256: sha256_hex(&line),
                });
                self.suffix = suffix;
                return Ok(());
            }
            let sequence = self.sequence_after(suffix.rows)?;
            let envelope = decode_next(offset, &line, sequence)?;
            suffix
                .unsupported
                .record(sequence, envelope.compatibility());
            suffix.rows += 1;
            suffix.length += line.len() as u64 + 1;
        }
    }

    /// Records a row this handle committed under the lock, as `committed`.
    pub(super) fn record_commit(&mut self, offset: u64, length: usize, committed: CommitPrefix) {
        self.push_row(offset, length, committed);
        self.suffix = Suffix::default();
        self.observed_size = self.prefix.length;
    }

    /// The log length at the latest refresh.
    pub(super) fn observed_size(&self) -> u64 {
        self.observed_size
    }

    /// Records this handle's own truncation of the tail.
    pub(super) fn record_repair(&mut self, size: u64) {
        self.suffix.tail = None;
        self.observed_size = size;
    }

    /// The offset and stored bytes of a confirmed row.
    pub(super) fn row_bytes(
        &self,
        file: &File,
        sequence: u64,
        counters: &mut GroupLogIoCounters,
    ) -> Result<(u64, Vec<u8>), GroupLogError> {
        let span = *sequence
            .checked_sub(1)
            .and_then(|index| usize::try_from(index).ok())
            .and_then(|index| self.rows.get(index))
            .ok_or(GroupLogError::InvalidRequest("sequence is not in the log"))?;
        let mut line = read_span(file, span.offset, u64::from(span.length) + 1)?;
        counters.log_bytes_read += line.len() as u64;
        if line.pop() != Some(b'\n') {
            return Err(GroupLogError::CorruptRecord {
                offset: span.offset,
                length: u64::from(span.length),
                problem: GroupRecordProblem::Syntax,
            });
        }
        Ok((span.offset, line))
    }

    /// Reads confirmed rows after `after_sequence`, validating each one again.
    pub(super) fn read_rows(
        &self,
        file: &File,
        after_sequence: u64,
        limit: usize,
        counters: &mut GroupLogIoCounters,
    ) -> Result<Vec<GroupLogRow>, GroupLogError> {
        let count = self
            .last_sequence()
            .saturating_sub(after_sequence)
            .min(limit.min(MAX_GROUP_LOG_PAGE_ROWS) as u64);
        let mut rows = Vec::with_capacity(count as usize);
        // `after_sequence` is caller input. A nonzero count puts it below the last sequence,
        // so each value here is a real row's sequence.
        for sequence in (1..=count).map(|index| after_sequence + index) {
            let (offset, bytes) = self.row_bytes(file, sequence, counters)?;
            let envelope = decode_next(offset, &bytes, sequence)?;
            rows.push(GroupLogRow {
                offset,
                bytes,
                envelope,
            });
        }
        Ok(rows)
    }

    /// Reads complete rows after the confirmed prefix. Callers keep them apart from
    /// committed history; they exist so the bytes stay inspectable.
    pub(super) fn read_suffix_rows(
        &self,
        file: &File,
        limit: usize,
        counters: &mut GroupLogIoCounters,
    ) -> Result<Vec<GroupLogRow>, GroupLogError> {
        seek(file, self.prefix.length)?;
        let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file.take(self.suffix.length));
        let count = self
            .suffix
            .rows
            .min(limit.min(MAX_GROUP_LOG_PAGE_ROWS) as u64);
        let mut rows = Vec::with_capacity(count as usize);
        let mut offset = self.prefix.length;
        for index in 0..count {
            let mut line = Vec::new();
            if !read_line(&mut reader, &mut line, offset, counters)? {
                return Err(stale("unconfirmed suffix changed while reading"));
            }
            let envelope = decode_next(offset, &line, self.sequence_after(index)?)?;
            let length = line.len() as u64 + 1;
            rows.push(GroupLogRow {
                offset,
                bytes: line,
                envelope,
            });
            offset += length;
        }
        Ok(rows)
    }
}

/// Exactly `length` bytes at `offset`. Callers bound `length` by the row limit.
pub(super) fn read_span(file: &File, offset: u64, length: u64) -> Result<Vec<u8>, GroupLogError> {
    seek(file, offset)?;
    let mut bytes = vec![0; length as usize];
    let mut cursor = file;
    cursor
        .read_exact(&mut bytes)
        .map_err(io_storage("read event log span"))?;
    Ok(bytes)
}

/// Fills `line` up to a newline, returning whether one was found. `line` never grows past
/// the row limit, whatever the file claims.
fn read_line(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
    offset: u64,
    counters: &mut GroupLogIoCounters,
) -> Result<bool, GroupLogError> {
    loop {
        let chunk = reader.fill_buf().map_err(io_storage("read event log"))?;
        if chunk.is_empty() {
            return Ok(false);
        }
        let newline = chunk.iter().position(|byte| *byte == b'\n');
        let content = newline.unwrap_or(chunk.len());
        if line.len() + content > MAX_GROUP_EVENT_BYTES {
            return Err(GroupLogError::OversizedRecord {
                offset,
                limit: MAX_GROUP_EVENT_BYTES as u64,
            });
        }
        line.extend_from_slice(&chunk[..content]);
        let consumed = content + usize::from(newline.is_some());
        reader.consume(consumed);
        counters.log_bytes_read += consumed as u64;
        if newline.is_some() {
            return Ok(true);
        }
    }
}
