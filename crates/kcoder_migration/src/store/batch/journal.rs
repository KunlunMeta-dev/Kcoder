//! One execution may retain one decoded checkpoint. Every new lease still
//! opens the journal and checks its exact bytes and current authorities.
use super::*;
use serde_json::value::RawValue;

// A plugin may acquire its first durable reference while the journal lock
// is released. No action may move or change its destination under a receipt.
fn same_planned_action(before: &BatchAction, after: &BatchAction) -> bool {
    before.action_id == after.action_id
        && before.item_ids == after.item_ids
        && match (&before.action, &after.action) {
            (BatchActionKind::Plugin { plan: a }, BatchActionKind::Plugin { plan: b }) => {
                a.target_name == b.target_name
                    && (a.reference.is_none() || a.reference == b.reference)
            }
            (a, b) => a == b,
        }
}

pub(super) struct RunnerJournal<'a> {
    store: &'a MigrationStore,
    id: &'a str,
    plan: &'a str,
    count: usize,
    observed: Option<MigrationJob>,
    bytes: Vec<u8>,
    encoding: Option<AssetEncoding>,
}

impl<'a> RunnerJournal<'a> {
    pub(super) fn new(store: &'a MigrationStore, id: &'a str, plan: &'a str, count: usize) -> Self {
        Self {
            store,
            id,
            plan,
            count,
            observed: None,
            bytes: Vec::new(),
            encoding: None,
        }
    }

    // Both entry points are called under the original batch journal lock.
    pub(super) fn refresh(&mut self) -> Result<&MigrationJob> {
        let current = self.store.read_journal(self.id)?;
        if let Some(observed) = &self.observed
            && current == self.bytes
        {
            self.store.validate_job(self.id, observed)?;
        } else {
            let next = self.store.decode_job(self.id, &current)?;
            let batch = next.batch.as_ref().context("migration_revision_conflict")?;
            ensure!(
                batch.plan_id.as_deref() == Some(self.plan) && batch.actions.len() == self.count,
                "migration_revision_conflict"
            );
            if let Some(previous) = self.observed.as_ref().and_then(|job| job.batch.as_ref()) {
                ensure!(
                    previous
                        .actions
                        .iter()
                        .zip(&batch.actions)
                        .all(|(a, b)| same_planned_action(a, b)),
                    "migration_revision_conflict"
                );
            }
            self.encoding = None;
            self.observed = Some(next);
            self.bytes = current;
        }
        self.observed.as_ref().context("migration_invalid_journal")
    }

    // Only the action, its inventory status, sequence and optional receipt can
    // change for a plain asset. Never expose a mutable job outside this module.
    pub(super) fn publish(
        &mut self,
        index: usize,
        status: ItemStatus,
        error: Option<String>,
        publication: Option<(ItemCommitReceipt, &BatchAction, &BatchTargets<'_>)>,
    ) -> Result<&MigrationJob> {
        let job = self
            .observed
            .as_mut()
            .context("migration_invalid_journal")?;
        if let Some((receipt, action, targets)) = publication {
            job.receipts.push(receipt);
            if !matches!(action.action, BatchActionKind::Asset { .. }) {
                self.encoding = None;
                self.store
                    .record_history_diagnostics(job, action, targets)?;
            }
        }
        set_action(job, index, status, error);
        bump(job)?;
        self.bytes.clear();
        if let Some(encoding) = &mut self.encoding {
            encoding.update(job, index)?;
            encoding.write(job.sequence, &mut self.bytes)?;
        } else {
            serde_json::to_writer(&mut self.bytes, job)?;
            self.encoding = AssetEncoding::capture(job, &self.bytes);
        }
        self.store.publish_journal(self.id, &self.bytes)?;
        Ok(job)
    }
}

// These borrowed ranges come only from our own canonical serialization.
// The surrounding fields stay intact even if the job contains optional data.
#[derive(Deserialize)]
struct Document<'a> {
    sequence: &'a RawValue,
    #[serde(borrow)]
    inventory: Inventory<'a>,
    receipts: &'a RawValue,
    #[serde(borrow)]
    batch: Batch<'a>,
}

#[derive(Deserialize)]
struct Inventory<'a> {
    #[serde(borrow)]
    items: &'a RawValue,
}

#[derive(Deserialize)]
struct Batch<'a> {
    #[serde(borrow)]
    actions: &'a RawValue,
}

struct AssetEncoding {
    fixed: [Vec<u8>; 5],
    items: Vec<Vec<u8>>,
    actions: Vec<Vec<u8>>,
    receipts: Vec<Vec<u8>>,
    item_index: Vec<usize>,
}

impl AssetEncoding {
    fn capture(job: &MigrationJob, bytes: &[u8]) -> Option<Self> {
        let batch = job.batch.as_ref()?;
        if batch.actions.len() < 16 || bytes.len() > 4 * 1024 * 1024 {
            return None;
        }
        let indexes = job
            .inventory
            .items
            .iter()
            .enumerate()
            .map(|(index, item)| (item.preview.id.as_str(), index))
            .collect::<std::collections::HashMap<_, _>>();
        let item_index = batch
            .actions
            .iter()
            .map(|action| {
                let [id] = action.item_ids.as_slice() else {
                    return None;
                };
                if !matches!(action.action, BatchActionKind::Asset { .. }) {
                    return None;
                }
                indexes.get(id.as_str()).copied()
            })
            .collect::<Option<Vec<_>>>()?;
        let doc: Document<'_> = serde_json::from_slice(bytes).ok()?;
        let mut offset = 0;
        let mut before = |field: &RawValue| {
            let part = field.get().as_bytes();
            let start = (part.as_ptr() as usize).checked_sub(bytes.as_ptr() as usize)?;
            let fixed = bytes.get(offset..start)?.to_vec();
            offset = start.checked_add(part.len())?;
            Some(fixed)
        };
        let fixed = [
            before(doc.sequence)?,
            before(doc.inventory.items)?,
            before(doc.receipts)?,
            before(doc.batch.actions)?,
            bytes.get(offset..)?.to_vec(),
        ];
        let rows = |field: &RawValue| {
            serde_json::from_str::<Vec<&RawValue>>(field.get())
                .ok()
                .map(|rows| {
                    rows.into_iter()
                        .map(|row| row.get().as_bytes().to_vec())
                        .collect()
                })
        };
        let encoding = Self {
            fixed,
            items: rows(doc.inventory.items)?,
            actions: rows(doc.batch.actions)?,
            receipts: rows(doc.receipts)?,
            item_index,
        };
        // Unsupported encodings fall back to full serialization for this job.
        let mut round_trip = Vec::with_capacity(bytes.len());
        encoding.write(job.sequence, &mut round_trip).ok()?;
        (round_trip == bytes).then_some(encoding)
    }

    fn update(&mut self, job: &MigrationJob, index: usize) -> Result<()> {
        let item = self.item_index[index];
        self.items[item] = serde_json::to_vec(&job.inventory.items[item])?;
        self.actions[index] = serde_json::to_vec(&job.batch.as_ref().unwrap().actions[index])?;
        for receipt in &job.receipts[self.receipts.len()..] {
            self.receipts.push(serde_json::to_vec(receipt)?);
        }
        Ok(())
    }

    fn write(&self, sequence: u64, bytes: &mut Vec<u8>) -> Result<()> {
        bytes.extend_from_slice(&self.fixed[0]);
        serde_json::to_writer(&mut *bytes, &sequence)?;
        for (i, rows) in [&self.items, &self.receipts, &self.actions]
            .into_iter()
            .enumerate()
        {
            bytes.extend_from_slice(&self.fixed[i + 1]);
            bytes.push(b'[');
            for (index, row) in rows.iter().enumerate() {
                if index != 0 {
                    bytes.push(b',');
                }
                bytes.extend_from_slice(row);
            }
            bytes.push(b']');
        }
        bytes.extend_from_slice(&self.fixed[4]);
        Ok(())
    }
}
