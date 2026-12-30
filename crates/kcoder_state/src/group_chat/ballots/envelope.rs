//! The bytes of one private record file, and the fixed names it lives under.
//!
//! An envelope binds a record to one private store, its room and its original public log, so a
//! vote file copied from another room is recognized as foreign rather than authorizing
//! anything here. `recordSha256` catches accidental corruption of a value that would still
//! decode. It stays inside this private file and is never returned: a ballot has few possible
//! values, so such a digest can be guessed.
use super::super::model::sha256_hex;
use super::model::{GroupBallotRecordProblem, GroupBallotRejection};
use kcoder_config::PortableLeaseIdentity;
use kcoder_types::group_chat::{
    GROUP_CHAT_SCHEMA_VERSION, GroupRoomId, PrivateBallotRecord, SealedBallotRef,
};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Write};

const RECORD_VERSION: u32 = 1;

/// What a record must agree with to belong to this store.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct RecordBinding {
    pub(super) store_id: String,
    pub(super) room_id: GroupRoomId,
    pub(super) source_store_id: String,
    pub(super) source_log_identity: PortableLeaseIdentity,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeOut<'a> {
    version: u32,
    store_id: &'a str,
    room_id: &'a GroupRoomId,
    source_store_id: &'a str,
    source_log_identity: &'a PortableLeaseIdentity,
    record_sha256: &'a str,
    record: &'a PrivateBallotRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnvelopeIn {
    // Declared for `deny_unknown_fields`; `VersionProbe` has already checked its value.
    #[serde(rename = "version")]
    _version: u32,
    store_id: String,
    room_id: GroupRoomId,
    source_store_id: String,
    source_log_identity: PortableLeaseIdentity,
    record_sha256: String,
    record: PrivateBallotRecord,
}

#[derive(Deserialize)]
struct VersionProbe {
    version: u32,
}

/// A reference is data, so it never reaches a path: only its fixed-length digest does. This
/// is a digest of the opaque public reference, not of the vote.
fn reference_digest(reference: &SealedBallotRef) -> String {
    sha256_hex(reference.as_str().as_bytes())
}

pub(super) fn record_file_name(reference: &SealedBallotRef) -> String {
    format!("{}.ballot", reference_digest(reference))
}

/// A retained copy has a name derived from its reference, so an interrupted re-publication can
/// be found by an exact probe. Nothing ever lists the directory.
pub(super) fn retained_file_name(reference: &SealedBallotRef, slot: u32) -> String {
    format!("{}.retained-{slot}", reference_digest(reference))
}

/// Stops an oversized value while it is being serialized, before it is fully allocated.
struct LimitedWriter {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for LimitedWriter {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<usize> {
        if self.bytes.len().saturating_add(chunk.len()) > self.limit {
            return Err(std::io::Error::other("value exceeds its size limit"));
        }
        self.bytes.extend_from_slice(chunk);
        Ok(chunk.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn serialize_bounded(value: &impl Serialize) -> Result<Vec<u8>, GroupBallotRejection> {
    let mut writer = LimitedWriter {
        bytes: Vec::new(),
        limit: super::MAX_GROUP_BALLOT_RECORD_BYTES,
    };
    serde_json::to_writer(&mut writer, value).map_err(|_| GroupBallotRejection::RecordTooLarge)?;
    Ok(writer.bytes)
}

/// The exact bytes for one record. Equal inputs give equal bytes, which is what lets a retry
/// be recognized as the same record.
pub(super) fn encode(
    binding: &RecordBinding,
    record: &PrivateBallotRecord,
) -> Result<Vec<u8>, GroupBallotRejection> {
    let digest = sha256_hex(&serialize_bounded(record)?);
    serialize_bounded(&EnvelopeOut {
        version: RECORD_VERSION,
        store_id: &binding.store_id,
        room_id: &binding.room_id,
        source_store_id: &binding.source_store_id,
        source_log_identity: &binding.source_log_identity,
        record_sha256: &digest,
        record,
    })
}

/// Decodes and authenticates one record. Serde errors are dropped: their text can quote input.
pub(super) fn decode(
    binding: &RecordBinding,
    reference: &SealedBallotRef,
    bytes: &[u8],
) -> Result<PrivateBallotRecord, GroupBallotRecordProblem> {
    use GroupBallotRecordProblem as Problem;

    let probe: VersionProbe = serde_json::from_slice(bytes).map_err(|_| Problem::Corrupt)?;
    if probe.version != RECORD_VERSION {
        return Err(Problem::UnsupportedVersion);
    }
    let envelope: EnvelopeIn = serde_json::from_slice(bytes).map_err(|_| Problem::Corrupt)?;
    let stored = RecordBinding {
        store_id: envelope.store_id,
        room_id: envelope.room_id,
        source_store_id: envelope.source_store_id,
        source_log_identity: envelope.source_log_identity,
    };
    if stored != *binding {
        return Err(Problem::ForeignStore);
    }
    let record = envelope.record;
    if record.schema_version != GROUP_CHAT_SCHEMA_VERSION {
        return Err(Problem::UnsupportedVersion);
    }
    record.validate_shape().map_err(|_| Problem::Corrupt)?;
    if record.ballot_ref != *reference {
        return Err(Problem::WrongReference);
    }
    let canonical = encode(binding, &record).map_err(|_| Problem::Corrupt)?;
    let digest = serialize_bounded(&record).map(|bytes| sha256_hex(&bytes));
    if digest.as_deref() != Ok(envelope.record_sha256.as_str()) || canonical != bytes {
        return Err(Problem::Corrupt);
    }
    Ok(record)
}

/// Reads at most `limit` bytes from the current position, or `None` if the file holds more.
/// The size is checked first, so an arbitrary file is never allocated.
pub(super) fn read_bounded(file: &File, limit: usize) -> std::io::Result<Option<Vec<u8>>> {
    let limit = limit as u64;
    let length = file.metadata()?.len();
    if length > limit {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(length as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= limit).then_some(bytes))
}
