//! Recover an absent derived pointer from original validated attempt records.
use super::*;

pub(super) fn identity(store: &TurnAttemptStore) -> Result<Option<(TurnAttemptIdentity, bool)>> {
    let records = store.list()?;
    let Some(latest) = records.iter().max_by_key(|record| record.accepted_at_ms) else {
        return Ok(None);
    };
    ensure!(
        records
            .iter()
            .filter(|record| record.accepted_at_ms == latest.accepted_at_ms)
            .count()
            == 1,
        "ambiguous latest attempt ordering"
    );
    // Do not sort by turn number: a history rewind can start a new branch.
    // An accepted/uncommitted latest record remains unknown in the normal reader;
    // never skip it in favor of an earlier successful turn.
    // The one registration created by team/work/create is the board's
    // durable anchor. Any further attempt, even a failure, keeps chat visible.
    let id = &latest.identity;
    let project_only = records.len() == 1
        && id
            .turn_id
            .strip_prefix("project-project-")
            .is_some_and(|key| {
                !key.is_empty() && id.attempt_id.strip_prefix("plan-project-") == Some(key)
            });
    Ok(Some((id.clone(), project_only)))
}
