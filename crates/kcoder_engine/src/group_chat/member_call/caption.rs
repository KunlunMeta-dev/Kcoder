//! Preview only the explicitly public field of ReportWorkPlan. Other tool inputs and
//! provider text or reasoning deltas never enter the room feed through this path.
use std::time::{Duration, Instant};

use kcoder_types::group_chat::CallActivity;
use serde::de::IgnoredAny;
use tokio::sync::mpsc;

pub(super) struct CaptionStream {
    state: CallActivity,
    updates: mpsc::UnboundedSender<CallActivity>,
    last: Option<Instant>,
    last_output: Option<Instant>,
    public_caption: bool,
}

impl CaptionStream {
    pub fn new(state: CallActivity, updates: mpsc::UnboundedSender<CallActivity>) -> Self {
        Self {
            state,
            updates,
            last: None,
            last_output: None,
            public_caption: true,
        }
    }

    pub fn ballot(
        call_id: kcoder_types::group_chat::GroupCallId,
        updates: mpsc::UnboundedSender<CallActivity>,
    ) -> Self {
        let mut stream = Self::new(
            CallActivity {
                call_id,
                activity: kcoder_types::group_chat::GroupWorkActivity::Streaming,
                plan: vec![],
                step: 0,
                caption: None,
                direct_answer: None,
                instruction_sequence: None,
            },
            updates,
        );
        stream.public_caption = false;
        stream
    }

    /// Liveness without publishing model text, reasoning or tool arguments.
    pub fn received_output(&mut self) {
        if self
            .last_output
            .is_some_and(|at| at.elapsed() < Duration::from_secs(20))
        {
            return;
        }
        self.last_output = Some(Instant::now());
        let mut pulse = self.state.clone();
        pulse.activity = kcoder_types::group_chat::GroupWorkActivity::Streaming;
        pulse.caption = None;
        pulse.direct_answer = None;
        pulse.plan.clear();
        pulse.step = 0;
        let _ = self.updates.send(pulse);
    }

    pub fn observe(&mut self, json: &str) {
        if !self.public_caption
            || json.len() > 4096
            || self
                .last
                .is_some_and(|at| at.elapsed() < Duration::from_millis(250))
        {
            return;
        }
        let Some(line) = public_reply(json) else {
            return;
        };
        if line.trim().chars().count() < 4
            || line.chars().any(char::is_control)
            || self.state.caption.as_ref() == Some(&line)
        {
            return;
        }
        self.last = Some(Instant::now());
        self.state.caption = Some(line);
        let _ = self.updates.send(self.state.clone());
    }
}

fn public_reply(json: &str) -> Option<String> {
    let mut tail = json.trim_start().strip_prefix('{')?.trim_start();
    loop {
        let mut key = serde_json::Deserializer::from_str(tail).into_iter::<String>();
        let name = key.next()?.ok()?;
        tail = tail[key.byte_offset()..]
            .trim_start()
            .strip_prefix(':')?
            .trim_start();
        if name == "reply" {
            if !tail.starts_with('"') {
                return None;
            }
            let mut value = serde_json::Deserializer::from_str(tail).into_iter::<String>();
            let line = match value.next()? {
                Ok(full) => full,
                Err(err) if err.is_eof() => {
                    // A chunk can end inside an escape or a UTF-16 surrogate pair.
                    (0..=12.min(tail.len() - 1)).find_map(|cut| {
                        let prefix = tail.get(..tail.len() - cut)?;
                        serde_json::from_str::<String>(&format!("{prefix}\"")).ok()
                    })?
                }
                Err(_) => return None,
            };
            return Some(line.chars().take(96).collect());
        }
        let mut other = serde_json::Deserializer::from_str(tail).into_iter::<IgnoredAny>();
        other.next()?.ok()?;
        tail = tail[other.byte_offset()..]
            .trim_start()
            .strip_prefix(',')?
            .trim_start();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extracts_only_public_text_from_fragmented_json() {
        assert_eq!(
            public_reply(r#"{"steps":[{"reply":"nested"}],"reply":"我先找"#).as_deref(),
            Some("我先找")
        );
        assert_eq!(
            public_reply(r#"{"reply":"先看\uD83D\u"#).as_deref(),
            Some("先看")
        );
        assert_eq!(
            public_reply(r#"{"reply":"先看\uD83D\uDCDA","steps":["秘密"]}"#).as_deref(),
            Some("先看📚")
        );
        assert_eq!(public_reply(r#"{"steps":["reply","private"]"#), None);
        assert_eq!(public_reply(r#"{"other":{"reply":"private"}}"#), None);
    }
}
