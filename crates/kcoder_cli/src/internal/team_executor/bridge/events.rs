//! Translate a validated, bounded provider result for a single CLI client.
//! Never relay a raw provider event, error, private header or tool request.
use super::*;
use serde_json::json;

pub(super) fn text_stream(
    adapter: Provider,
    model: &str,
    text: &str,
    usage: Option<&TeamTokenUsage>,
) -> Result<Vec<u8>> {
    ensure!(
        !text.trim().is_empty()
            && text.len() <= kcoder_types::team_work::MAX_REPORT_BYTES
            && !text.contains('\0'),
        "team_executor_invalid_report"
    );
    let id = uuid::Uuid::new_v4().simple().to_string();
    let message_id = format!("msg_{id}");
    let events = match adapter {
        Provider::Codex => {
            let response_id = format!("resp_{id}");
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_secs();
            let item = json!({"id":message_id,"type":"message","role":"assistant","status":"completed",
            "content":[{"type":"output_text","text":text,"annotations":[]}]});
            let mut complete = json!({"id":response_id,"object":"response","created_at":now,"status":"completed","model":model,"output":[item]});
            if let Some(u) = usage {
                complete["usage"] = json!({"input_tokens":u.input_tokens,"output_tokens":u.output_tokens,"total_tokens":u.input_tokens+u.output_tokens});
            }
            vec![
                json!({"type":"response.created","sequence_number":0,"response":{"id":response_id,"object":"response","status":"in_progress","created_at":now,"model":model,"output":[]}}),
                json!({"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"id":message_id,"type":"message","role":"assistant","status":"in_progress","content":[]}}),
                json!({"type":"response.content_part.added","sequence_number":2,"item_id":message_id,"output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}),
                json!({"type":"response.output_text.delta","sequence_number":3,"item_id":message_id,"output_index":0,"content_index":0,"delta":text}),
                json!({"type":"response.output_text.done","sequence_number":4,"item_id":message_id,"output_index":0,"content_index":0,"text":text}),
                json!({"type":"response.output_item.done","sequence_number":5,"output_index":0,"item":item}),
                json!({"type":"response.completed","sequence_number":6,"response":complete}),
            ]
        }
        Provider::Claude => {
            let mut start = json!({"type":"message_start","message":{"type":"message","id":message_id,"model":model,"role":"assistant",
            "content":[],"stop_reason":null,"stop_sequence":null}});
            let mut delta = json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}});
            if let Some(u) = usage {
                start["message"]["usage"] =
                    json!({"input_tokens":u.input_tokens,"output_tokens":0});
                delta["usage"] = json!({"output_tokens":u.output_tokens});
            }
            vec![
                start,
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}),
                json!({"type":"content_block_stop","index":0}),
                delta,
                json!({"type":"message_stop"}),
            ]
        }
    };
    let mut frames = Vec::new();
    for event in events {
        use std::io::Write;
        writeln!(
            frames,
            "event: {}\ndata: {}\n",
            event["type"]
                .as_str()
                .context("team_executor_invalid_frame")?,
            event
        )?;
    }
    Ok(frames)
}
