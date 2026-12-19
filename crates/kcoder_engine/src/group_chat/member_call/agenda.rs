//! Reporting windows are soft scheduling hints from the current chair.
use kcoder_types::{
    ToolDefinition,
    group_chat::{CallStarted, GroupMemberId, GroupPhase, GroupRoomState},
};
use serde_json::{Value, json};

#[derive(Clone)]
pub(crate) struct ChairSchedule {
    chair: GroupMemberId,
    revision: u32,
    windows: [u64; 3],
}

impl ChairSchedule {
    pub(crate) fn from_tool(start: &CallStarted, value: &Value) -> Option<Self> {
        let seconds = |name: &str| {
            value
                .get(name)?
                .as_u64()?
                .checked_mul(1000)
                .filter(|ms| *ms > 0)
        };
        Some(Self {
            chair: start.member_id.clone(),
            revision: start.snapshot.charter_revision,
            windows: [seconds("proposal")?, seconds("review")?, seconds("vote")?],
        })
    }

    pub(crate) fn for_room(&self, room: &GroupRoomState) -> Option<u64> {
        if self.chair != room.author || self.revision != room.charter_revision {
            return None;
        }
        Some(
            self.windows[match room.phase {
                GroupPhase::Proposing => 0,
                GroupPhase::Reviewing => 1,
                GroupPhase::Voting => 2,
                _ => return None,
            }],
        )
    }
}

pub(super) fn offer(tool: &mut ToolDefinition) {
    let seconds = json!({"type":"integer","minimum":1});
    tool.input_schema["properties"]["reportingSeconds"] = json!({
        "description":"Chair only. Targets for first usable results in seconds. These do not cancel member requests.",
        "type":"object","required":["proposal","review","vote"],"additionalProperties":false,
        "properties":{"proposal":seconds,"review":seconds,"vote":seconds}
    });
}
