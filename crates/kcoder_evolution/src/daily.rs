//! A single day of review checkpoints in the user's private store.
//! The caller holds the daily-review job lease across the model request.

use crate::error::Result;
use crate::store::{EvolutionStore, read_versioned_in};
use kcoder_types::evolution::EvolutionDailyReview;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const DAILY_REVIEW_IDLE_MINUTES: u32 = 5;
pub const DAILY_FINDING_PREFIX: &str = "daily review finding\n";
const FILE: &str = "daily-review.json";
const VERSION: u32 = 1;

#[derive(Clone, Default, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DailyReviewCursor {
    /// Modified time of a completely reviewed transcript. Zero while paging.
    pub modified_ms: u64,
    pub through_ms: u64,
    pub through_id: String,
    pub reviewed_at_ms: u64,
    pub findings: u32,
    pub failed_at_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DailyReviewLedger {
    version: u32,
    day: String,
    sessions: BTreeMap<String, DailyReviewCursor>,
}

impl DailyReviewLedger {
    pub fn cursor(&self, id: &str) -> DailyReviewCursor {
        self.sessions.get(id).cloned().unwrap_or_default()
    }

    pub fn status(&self) -> EvolutionDailyReview {
        let mut status = EvolutionDailyReview {
            day: self.day.clone(),
            idle_minutes: DAILY_REVIEW_IDLE_MINUTES,
            ..Default::default()
        };
        let mut last = 0;
        for cursor in self.sessions.values() {
            status.reviewed_sessions += u32::from(cursor.reviewed_at_ms > 0);
            status.failed_sessions += u32::from(cursor.failed_at_ms > 0);
            status.findings = status.findings.saturating_add(cursor.findings);
            last = last.max(cursor.reviewed_at_ms).max(cursor.failed_at_ms);
        }
        status.last_run_at = (last > 0).then(|| crate::rfc3339_from_unix_ms(last));
        status
    }
}

impl EvolutionStore {
    pub fn daily_reviews(&self, day: &str) -> Result<DailyReviewLedger> {
        let value = read_versioned_in::<DailyReviewLedger>(self.directory(), FILE, VERSION)?;
        Ok(value
            .filter(|ledger| ledger.day == day)
            .unwrap_or_else(|| DailyReviewLedger {
                version: VERSION,
                day: day.to_owned(),
                sessions: BTreeMap::new(),
            }))
    }

    /// A reset or another writer must not be overwritten by a late response.
    pub fn update_daily_review(
        &self,
        day: &str,
        id: &str,
        previous: &DailyReviewCursor,
        next: &DailyReviewCursor,
    ) -> Result<bool> {
        let _lock = self.lock()?;
        let mut ledger = self.daily_reviews(day)?;
        if &ledger.cursor(id) != previous {
            return Ok(false);
        }
        ledger.sessions.insert(id.to_owned(), next.clone());
        self.write_json(FILE, &ledger)?;
        Ok(true)
    }
}
