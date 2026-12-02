//! Append-only presentation records, one file per confirmed member call.
//! Room decisions and call settlements remain in the group event log.

use anyhow::{Result, ensure};
use kcoder_config::PrivateDirectory;
use kcoder_types::group_chat::{GroupCallId, GroupCallProcessEntry};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
};

const MAX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ROW: usize = 64 * 1024;
const PAGE_BYTES: usize = 128 * 1024;
const TERMINAL_RESERVE: u64 = 128;

fn leaf(id: &GroupCallId) -> Result<OsString> {
    ensure!(id.is_valid(), "invalid group process identity");
    Ok(format!("process-{:x}.jsonl", Sha256::digest(id.as_str())).into())
}

pub struct GroupCallProcessWriter {
    file: File,
    bytes: u64,
}

impl GroupCallProcessWriter {
    /// The caller owns the worker for this confirmed `CallStarted`.
    pub fn create(lease: &super::GroupSessionLease, id: &GroupCallId) -> Result<Self> {
        Self::create_in(lease.process_directory()?, id)
    }

    fn create_in(group: &PrivateDirectory, id: &GroupCallId) -> Result<Self> {
        let file = group.open_read_write_file(&leaf(id)?, true)?;
        group.portable_regular_handle_identity(&file)?;
        Ok(Self { file, bytes: 0 })
    }

    /// A full capture still reserves room for its explicit terminal marker.
    pub fn append(&mut self, entry: &GroupCallProcessEntry) -> Result<bool> {
        let mut bytes = serde_json::to_vec(entry)?;
        bytes.push(b'\n');
        let reserve = if matches!(entry, GroupCallProcessEntry::CaptureFinished { .. }) {
            0
        } else {
            TERMINAL_RESERVE
        };
        if bytes.len() > MAX_ROW || self.bytes + bytes.len() as u64 + reserve > MAX_BYTES {
            return Ok(false);
        }
        self.file.write_all(&bytes)?;
        self.bytes += bytes.len() as u64;
        Ok(true)
    }

    pub fn sync(&self) -> Result<()> {
        Ok(self.file.sync_data()?)
    }
}

pub struct GroupCallProcessPage {
    pub entries: Vec<GroupCallProcessEntry>,
    pub next_offset: u64,
    pub has_more: bool,
}

/// Reads only whole rows at one append boundary. The last row may still be in flight.
pub(super) fn read_group_call_process(
    group: &PrivateDirectory,
    id: &GroupCallId,
    after: u64,
) -> Result<Option<GroupCallProcessPage>> {
    let mut file = match group.open_single_link_regular_file(&leaf(id)?) {
        Ok(file) => file,
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    group.portable_regular_handle_identity(&file)?;
    let end = file.metadata()?.len();
    ensure!(
        end <= MAX_BYTES && after <= end,
        "invalid group process cursor"
    );
    if after > 0 {
        file.seek(SeekFrom::Start(after - 1))?;
        let mut delimiter = [0];
        file.read_exact(&mut delimiter)?;
        ensure!(
            delimiter[0] == b'\n',
            "invalid group process cursor boundary"
        );
    }
    let mut reader = BufReader::new(file.take(end - after));
    let mut entries = Vec::new();
    let mut next = after;
    let mut line = Vec::new();
    while next - after < PAGE_BYTES as u64 {
        line.clear();
        let length = (&mut reader)
            .take(MAX_ROW as u64 + 1)
            .read_until(b'\n', &mut line)?;
        ensure!(length <= MAX_ROW, "invalid group process row size");
        if line.last() != Some(&b'\n') {
            break;
        }
        entries.push(serde_json::from_slice(&line)?);
        next += length as u64;
    }
    Ok(Some(GroupCallProcessPage {
        entries,
        next_offset: next,
        has_more: next - after >= PAGE_BYTES as u64 && next < end,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn limits_capture_and_reads_to_bounded_pages() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let group = PrivateDirectory::open_existing(directory.path())?
            .create_private_child(OsStr::new("group"))?;
        let call = GroupCallId::new("bounded-member-call");
        let mut writer = GroupCallProcessWriter::create_in(&group, &call)?;
        let row = GroupCallProcessEntry::Text {
            request: 1,
            block: 0,
            thinking: false,
            text: "a".repeat(8 * 1024),
        };
        let terminal = GroupCallProcessEntry::CaptureFinished { truncated: true };
        let mut written = 0;
        while writer.append(&row)? {
            written += 1;
        }
        assert!(writer.append(&terminal)?);
        assert!(writer.bytes <= MAX_BYTES);

        let mut offset = 0;
        let mut rows = 0;
        loop {
            let page = read_group_call_process(&group, &call, offset)?.unwrap();
            assert!(page.next_offset > offset);
            assert!(page.next_offset - offset <= (PAGE_BYTES + MAX_ROW) as u64);
            offset = page.next_offset;
            rows += page.entries.len();
            if !page.has_more {
                assert_eq!(page.entries.last(), Some(&terminal));
                break;
            }
        }
        assert_eq!(rows, written + 1);
        assert_eq!(offset, writer.bytes);
        Ok(())
    }

    #[test]
    fn replays_confirmed_rows_and_leaves_a_partial_write_at_the_same_cursor() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let group = PrivateDirectory::open_existing(directory.path())?
            .create_private_child(OsStr::new("group"))?;
        let call = GroupCallId::new("member-call-1");
        assert!(read_group_call_process(&group, &call, 0)?.is_none());
        let mut writer = GroupCallProcessWriter::create_in(&group, &call)?;
        assert!(GroupCallProcessWriter::create_in(&group, &call).is_err());
        let request = GroupCallProcessEntry::ModelRequest { number: 1 };
        assert!(writer.append(&request)?);
        let cursor = read_group_call_process(&group, &call, 0)?.unwrap();
        assert_eq!(cursor.entries, vec![request]);
        assert!(read_group_call_process(&group, &call, 1).is_err());
        writer.file.write_all(b"{\"type\":\"capture_finished\"")?;
        let partial = read_group_call_process(&group, &call, cursor.next_offset)?.unwrap();
        assert_eq!(partial.next_offset, cursor.next_offset);
        assert!(partial.entries.is_empty() && !partial.has_more);
        writer.file.write_all(b",\"truncated\":false}\n")?;
        let finished = read_group_call_process(&group, &call, partial.next_offset)?.unwrap();
        assert_eq!(
            finished.entries,
            vec![GroupCallProcessEntry::CaptureFinished { truncated: false }]
        );
        Ok(())
    }
}
