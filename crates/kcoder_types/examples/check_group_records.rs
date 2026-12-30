//! Read-only JSONL shape audit. This does not check log commits, ownership or permissions.
use kcoder_types::group_chat::{GroupEventCompatibility, GroupEventEnvelope};
use std::io::{BufRead, Read};

fn main() -> std::io::Result<std::process::ExitCode> {
    // An audit input bound, deliberately above the State log's one-MiB row limit.
    const MAX_INPUT_ROW: u64 = 2 * 1024 * 1024;
    let mut input = std::io::stdin().lock();
    let (mut known, mut unsupported, mut invalid) = (0_u64, 0_u64, 0_u64);
    let mut complete = true;
    let mut failures = Vec::new();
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
        if row.len() as u64 > MAX_INPUT_ROW {
            invalid += 1;
            complete = false;
            break;
        }
        match serde_json::from_slice::<GroupEventEnvelope>(&row) {
            Ok(event) if event.compatibility() == GroupEventCompatibility::Known => known += 1,
            Ok(_) => unsupported += 1,
            Err(error) => {
                invalid += 1;
                if failures.len() < 16 {
                    failures.push(serde_json::json!({"record": known + unsupported + invalid,
                        "error": error.to_string()}));
                }
            }
        }
    }
    println!(
        "{}",
        serde_json::json!({"formatOnly": true, "complete": complete,
            "known": known, "unsupported": unsupported, "invalid": invalid, "failures": failures})
    );
    Ok(if complete && unsupported == 0 && invalid == 0 {
        std::process::ExitCode::SUCCESS
    } else {
        std::process::ExitCode::FAILURE
    })
}
