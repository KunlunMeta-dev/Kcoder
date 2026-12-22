use super::*;
use std::{ffi::OsString, time::SystemTime};

const MAX_JOURNAL_ENTRIES: usize = 8192;

/// Private journal locator held by one paged inventory.
pub struct GroupCreationListEntry {
    leaf: OsString,
    modified: SystemTime,
}

impl GroupCreationJournal {
    pub fn snapshot_receipts(&self) -> Result<Vec<GroupCreationListEntry>> {
        self.verify_roots()?;
        let mut entries = Vec::new();
        self.records
            .visit_entry_names_bounded(MAX_JOURNAL_ENTRIES, |leaf| {
                if receipt_digest(leaf).is_some() {
                    let modified = self
                        .records
                        .entry_metadata(leaf)
                        .and_then(|meta| Ok(meta.modified()?))
                        .unwrap_or(SystemTime::UNIX_EPOCH);
                    entries.push(GroupCreationListEntry {
                        leaf: leaf.to_owned(),
                        modified,
                    });
                }
                Ok(())
            })?;
        self.verify_roots()?;
        entries.sort_by(|left, right| {
            right
                .modified
                .cmp(&left.modified)
                .then(left.leaf.cmp(&right.leaf))
        });
        Ok(entries)
    }

    pub fn observe_receipt(
        &self,
        entry: &GroupCreationListEntry,
    ) -> Result<Option<(GroupRoomId, String)>> {
        let digest = receipt_digest(&entry.leaf).context("invalid group list locator")?;
        let record = self
            .read(&entry.leaf, digest)?
            .context("group receipt disappeared")?;
        let ready = record.ready.context("group creation is unconfirmed")?;
        let history = self.history_path(&record.room_id);
        if let Err(error) = self.verify_ready(&history, &record.room_id, &ready) {
            if kcoder_state::read_session_history_deletion(&history, &self.workspace).is_ok_and(
                |proof| {
                    proof.is_some_and(|proof| {
                        proof.is_group() && proof.thread_id() == record.room_id.as_str()
                    })
                },
            ) {
                return Ok(None);
            }
            return Err(error);
        }
        ready.room.validate_shape().map_err(anyhow::Error::msg)?;
        Ok(Some((record.room_id, ready.room.charter.topic)))
    }
}

fn receipt_digest(leaf: &OsStr) -> Option<&str> {
    let name = leaf.to_str()?.strip_suffix(".json")?;
    is_digest(name).then_some(name)
}
