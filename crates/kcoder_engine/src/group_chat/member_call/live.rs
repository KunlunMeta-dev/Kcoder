use kcoder_tools::ToolOutput;
use kcoder_types::{
    Message, ToolDefinition,
    group_chat::{CallActivity, GroupCallId, GroupWorkActivity},
};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::mpsc;

pub(crate) type Direction = (u64, String);

pub(super) struct LiveWork {
    pub directions: mpsc::UnboundedReceiver<Direction>,
    updates: mpsc::UnboundedSender<CallActivity>,
    state: CallActivity,
    applied: Arc<AtomicU64>,
    answered: Option<u64>,
}

impl LiveWork {
    pub fn new(
        applied: Arc<AtomicU64>,
        call_id: GroupCallId,
        updates: mpsc::UnboundedSender<CallActivity>,
        directions: mpsc::UnboundedReceiver<Direction>,
    ) -> Self {
        Self {
            directions,
            updates,
            applied,
            answered: None,
            state: CallActivity {
                call_id,
                activity: GroupWorkActivity::Preparing,
                plan: vec![],
                caption: None,
                direct_answer: None,
                step: 0,
                instruction_sequence: None,
            },
        }
    }

    pub fn activity(&mut self, activity: GroupWorkActivity) {
        if self.state.activity != activity {
            self.state.activity = activity;
            let _ = self.updates.send(self.state.clone());
        }
    }

    pub fn note(&mut self, activity: GroupWorkActivity, caption: String) {
        self.state.activity = activity;
        self.state.caption = Some(caption.chars().take(96).collect());
        let _ = self.updates.send(self.state.clone());
    }

    pub fn apply(&mut self, first: Direction, messages: &mut Vec<Message>) {
        let mut instruction = Some(first);
        while let Some((sequence, content)) = instruction {
            messages.push(Message::user_text(format!("A user addressed you during this call. Follow this update within the current meeting task and permissions:\n{content}")));
            self.state.instruction_sequence = Some(sequence);
            instruction = self.directions.try_recv().ok();
        }
        self.state.caption = None;
        self.state.plan.clear();
        self.state.step = 0;
        self.state.activity = GroupWorkActivity::Preparing;
    }

    pub fn request_started(&mut self) {
        if let Some(seq) = self.state.instruction_sequence
            && self.applied.swap(seq, Ordering::AcqRel) != seq
        {
            let _ = self.updates.send(self.state.clone());
        }
    }

    pub fn has_direction(&self) -> bool {
        self.state.instruction_sequence.is_some()
    }

    pub fn caption_stream(&self) -> super::caption::CaptionStream {
        super::caption::CaptionStream::new(self.state.clone(), self.updates.clone())
    }

    pub fn report(&mut self, input: &serde_json::Value) -> ToolOutput {
        let mut next = self.state.clone();
        if let Some(reply) = input.get("reply").and_then(|v| v.as_str()) {
            next.caption = Some(reply.trim().to_owned());
        }
        if let Some(answer) = input.get("answer").and_then(|v| v.as_str()) {
            next.direct_answer = Some(answer.trim().to_owned());
        }
        if input.get("steps").is_some() || input.get("current").is_some() {
            let Some(plan) = input
                .get("steps")
                .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
            else {
                return ToolOutput::error("Supply a short list of public tasks.");
            };
            let Some(step) = input["current"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .and_then(|n| n.checked_sub(1))
            else {
                return ToolOutput::error("current starts at 1.");
            };
            if plan.is_empty() {
                return ToolOutput::error("Provide at least one concrete task.");
            }
            if input.get("reply").is_none() && (next.step != step || next.plan != plan) {
                next.caption = None;
            }
            next.plan = plan;
            next.step = step;
        }
        if next.validate_shape().is_err() {
            return ToolOutput::error(
                "Use a single-line reply up to 96 characters, an existing current step, and an answer up to 240 characters only when replying to an addressed user message.",
            );
        }
        if next.caption.is_none() && next.plan.is_empty() && next.direct_answer.is_none() {
            return ToolOutput::error("Supply a public reply, a plan, or an answer to the user.");
        }
        if next.direct_answer.is_some() {
            if self.answered == next.instruction_sequence {
                next.direct_answer = None;
            } else {
                self.answered = next.instruction_sequence;
            }
        }
        if next != self.state {
            let _ = self.updates.send(next.clone());
            next.direct_answer = None;
            self.state = next;
        }
        ToolOutput::text("Update delivered. Continue and submit the required phase result.")
    }
}

pub(super) fn plan_tool() -> ToolDefinition {
    ToolDefinition {
        name: "ReportWorkPlan".into(),
        description: "Show a public work bubble. Write reply FIRST: one natural, specific sentence in the meeting language (aim for 40 Chinese characters). Add steps and current together for multi-step work. Use up to four steps. On each step change give a fresh short update on the current finding and next action. For a question addressed to you during this call, send its direct user-facing answer here once known. Never disclose private reasoning, secrets, or raw tool arguments.".into(),
        input_schema: serde_json::json!({"type":"object","properties":{"reply":{"type":"string","minLength":1,"maxLength":96},"steps":{"type":"array","items":{"type":"string","maxLength":96},"minItems":1,"maxItems":4},"current":{"type":"integer","minimum":1,"maximum":4},"answer":{"type":"string","minLength":1,"maxLength":240}},"additionalProperties":false}),
    }
}
