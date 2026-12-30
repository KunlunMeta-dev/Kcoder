//! Read-only JSONL replay, or an existing bound store audit through production State guards.
//! Neither mode repairs history, creates a lease file or admits Native execution.
use kcoder_state::group_chat::{GroupProjection, GroupSessionLease};
use kcoder_types::group_chat::{GroupEvent, GroupEventEnvelope, GroupRoomId};
use std::io::{BufRead, Read};
use std::path::Path;

fn bound_store(history: &Path, room: GroupRoomId) -> anyhow::Result<serde_json::Value> {
    let lease = GroupSessionLease::acquire_existing(history, room)?;
    let observed = lease.with_confirmed_group(report)?;
    lease.verify()?;
    Ok(observed)
}

fn report(projection: &GroupProjection) -> serde_json::Value {
    serde_json::json!({
        "observedThrough": projection.observed_through(),
        "appliedThrough": projection.applied_through(),
        "complete": projection.proves_absence(),
        "phase": projection.room().map(|room| room.phase),
        "unresolvedCalls": projection.unresolved_calls().count(),
    })
}

fn main() -> std::io::Result<std::process::ExitCode> {
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    if !arguments.is_empty() {
        let checked = (|| -> anyhow::Result<serde_json::Value> {
            anyhow::ensure!(
                arguments.len() == 3 && arguments[0] == "--bound-store",
                "expected --bound-store <history-path> <room-id>"
            );
            let room = arguments[2]
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("invalid room identifier"))?;
            bound_store(Path::new(&arguments[1]), GroupRoomId::new(room))
        })();
        let complete = checked
            .as_ref()
            .is_ok_and(|observed| observed["complete"] == true);
        let (observed, failure) = match checked {
            Ok(observed) => (Some(observed), None),
            Err(error) => (None, Some(error.to_string())),
        };
        println!(
            "{}",
            serde_json::json!({"boundStoreReadOnly": true, "nativeExecutionAdmitted": false,
                "complete": complete, "observed": observed, "failure": failure})
        );
        return Ok(if complete {
            std::process::ExitCode::SUCCESS
        } else {
            std::process::ExitCode::FAILURE
        });
    }
    const MAX_INPUT_ROW: u64 = 2 * 1024 * 1024;
    let mut input = std::io::stdin().lock();
    let mut projection: Option<GroupProjection> = None;
    let mut rooms = Vec::new();
    let mut failure = None;
    let mut rows = 0_u64;
    loop {
        let mut row = Vec::new();
        if input
            .by_ref()
            .take(MAX_INPUT_ROW + 1)
            .read_until(b'\n', &mut row)?
            == 0
        {
            break;
        }
        rows += 1;
        if row.len() as u64 > MAX_INPUT_ROW {
            failure = Some("audit input row exceeds limit".to_owned());
            break;
        }
        let event: GroupEventEnvelope = match serde_json::from_slice(&row) {
            Ok(event) => event,
            Err(_) => {
                failure = Some("event decoding failed".to_owned());
                break;
            }
        };
        if let Some(GroupEvent::RoomCreated(configuration)) = event.known_event()
            && event.sequence() == 1
        {
            if let Some(previous) = projection.take() {
                rooms.push(report(&previous));
            }
            projection = Some(GroupProjection::new(configuration.room_id.clone()));
        }
        let Some(current) = &mut projection else {
            failure = Some("input must start with RoomCreated".to_owned());
            break;
        };
        if let Err(error) = current.apply(&event) {
            failure = Some(error.to_string());
            break;
        }
    }
    if let Some(current) = projection {
        rooms.push(report(&current));
    }
    let complete =
        failure.is_none() && !rooms.is_empty() && rooms.iter().all(|room| room["complete"] == true);
    println!(
        "{}",
        serde_json::json!({
            "causalReplayOnly": true, "rows": rows, "rooms": rooms,
            "complete": complete, "failure": failure,
        })
    );
    Ok(if complete {
        std::process::ExitCode::SUCCESS
    } else {
        std::process::ExitCode::FAILURE
    })
}
