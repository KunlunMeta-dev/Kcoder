//! Answer the user's consultations: one call per addressed member and question.
use super::*;
use crate::group_chat::consult;
use kcoder_types::group_chat::{GroupMemberId, GroupPhaseSnapshot};

// Shared facts in earlier turns are already in every member's input. Only
// assignments that consume another answer need the preceding calls to settle.
fn needs_prior_answers(task: &str) -> bool {
    let task = task.to_lowercase();
    // Match the object of the reference, not a later instruction to output a result.
    let peer_reference = task.match_indices("根据前").any(|(offset, prefix)| {
        let rest = task[offset + prefix.len()..].trim_start();
        let rest = rest.strip_prefix('面').unwrap_or(rest);
        let rest = rest.strip_prefix('的').unwrap_or(rest);
        [
            "者", "一位", "两位", "几位", "那位", "成员", "一项", "结果", "回答", "回复", "结论",
            "意见", "建议", "方案",
        ]
        .iter()
        .any(|noun| rest.starts_with(noun))
    });
    peer_reference
        || [
            "对比",
            "比较",
            "汇总",
            "综合",
            "算出的",
            "上一位",
            "前一位",
            "based on their",
            "compare",
            "synthesize",
            "summarize their",
        ]
        .iter()
        .any(|term| task.contains(term))
}

#[test]
fn independent_assignments_can_share_history_while_synthesis_waits() {
    for task in [
        "根据前面确认的人数和箱容量，计算至少需要多少个箱子。",
        "根据前面确认的人数算出箱数，并给出结果。",
        "根据前文的单价写出预算。",
        "在甲、乙两种方案中解释前者。",
        "核对供应商，查阅他们的官网。",
        "Use the previously confirmed attendee count to calculate boxes.",
    ] {
        assert!(!needs_prior_answers(task), "{task}");
    }
    for task in [
        "根据前面的结果给出选择。",
        "根据前面那位成员查到的报价计算总价。",
        "根据前两位的资料写建议。",
        "根据前两位的资料对比。",
        "核对上一位算出的总价。",
        "汇总两位的建议。",
        "Based on their results, choose the cheaper option.",
    ] {
        assert!(needs_prior_answers(task), "{task}");
    }
}

impl GroupRoomDriver {
    pub(super) fn opening_scope<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: &impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<Option<GroupDriverStep>, GroupDriverError> {
        let projection = self.projection();
        let Some(id) = consult::opening_request(projection) else {
            return Ok(None);
        };
        let room = projection.room().unwrap();
        if engine(&room.author).is_none()
            || !room.members.iter().any(|m| {
                m.profile.member_id == room.author && matches!(m.status, MemberStatus::Online {})
            })
        {
            return Ok(None);
        }
        let asked = projection
            .consult_questions()
            .find(|(_, q)| q.client_request_id == id)
            .map(|(seq, _)| seq);
        if let Some(sequence) = asked {
            let reply_id =
                kcoder_types::group_chat::ClientMessageId::new(format!("chair-reply-{sequence}"));
            if projection.messages_after(sequence).any(|m| matches!(m,
                kcoder_state::group_chat::GroupMessage::User(user) if user.message.client_message_id == reply_id)) {
                return Ok(None);
            }
            let call = projection.calls().find(|call| call.start.member_id == room.author
                && matches!(call.start.purpose, GroupCallPurpose::ConsultAnswer {question_sequence} if question_sequence == sequence));
            if let Some(end) = call.and_then(|call| call.settlement.as_ref()) {
                if matches!(&end.settled.submission, Some(kcoder_types::group_chat::AcceptedSubmission::ConsultAnswered(answer))
                    if answer.markdown.trim_start().starts_with("[ASK_USER]"))
                {
                    // The reply is bound to this question. Other consultations can proceed.
                    return Ok(Some(
                        self.maybe_answer(expected, at_ms, now, engine)?
                            .unwrap_or_else(|| self.idle(None)),
                    ));
                }
                return Ok(None);
            }
            return Ok(Some(
                self.maybe_answer(expected, at_ms, now, engine)?
                    .unwrap_or_else(|| self.idle(None)),
            ));
        }
        Ok(None)
    }

    /// Starts the oldest answer no addressed member has tried yet. Empty targets mean the
    /// recorder, or the author in a room without one; named targets answer in parallel, each
    /// as soon as it is free. A failed answer is not retried: the user sees that target's
    /// failure and can ask again.
    pub(super) fn maybe_answer<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: &impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<Option<GroupDriverStep>, GroupDriverError> {
        let projection = self.projection();
        let room = projection.room().expect("a running room has state");
        if room.paused == Some(kcoder_types::group_chat::PauseReason::BudgetReached) {
            return Ok(None);
        }
        let attempted = |sequence: u64, member: &GroupMemberId| {
            projection.calls().any(|call| {
                &call.start.member_id == member
                    && matches!(call.start.purpose,
                        GroupCallPurpose::ConsultAnswer { question_sequence }
                            if question_sequence == sequence)
            })
        };
        let redirected = projection.latest_chat_redirect_through(projection.applied_through());
        let meeting_started = projection
            .phase_history()
            .first()
            .filter(|change| change.from == GroupPhase::Configuring)
            .map(|change| change.sequence);
        let next = projection
            .consult_questions()
            .find_map(|(sequence, asked)| {
                if room.paused.is_some() && asked.meeting_follow_up { return None; }
                if room.phase == GroupPhase::Configuring && !asked.meeting_follow_up { return None; }
                if asked.meeting_follow_up && meeting_started.is_some_and(|start| sequence < start) { return None; }
                if room.phase == GroupPhase::Configuring && asked.meeting_follow_up && redirected.is_some_and(|seq| sequence < seq) { return None; }
                let route = asked.routes_through_chair() || asked.chair_can_delegate(room);
                let local_reply = consult::casual_status(room, asked) || consult::phase_reply(room, asked).is_some();
                let chair_answer = route.then(|| projection.consult_answers().find(|answer| {
                    answer.member_id == &room.author && projection.call(answer.call_id).is_some_and(|call|
                        matches!(call.start.purpose, GroupCallPurpose::ConsultAnswer { question_sequence } if question_sequence == sequence))
                })).flatten();
                let task_text = chair_answer.as_ref().map_or(asked.question.as_str(), |a| a.content.markdown.as_str());
                let tasks = if route { consult::pending_chair_assignments(room, task_text) } else { kcoder_types::group_chat::chat_assignments(room, task_text) };
                let ready = |id: &GroupMemberId| {
                    if !asked.meeting_follow_up || room.phase != GroupPhase::Configuring { return true; }
                    let Some(index) = tasks.iter().position(|(target, _)| *target == id) else { return true; };
                    !needs_prior_answers(tasks[index].1) ||
                        tasks[..index].iter().filter(|(target, _)| *target != id && (route || asked.targets.contains(target))).all(|(target, _)|
                            engine(target).is_none() ||
                            !room.members.iter().any(|m| &m.profile.member_id == *target && matches!(m.status, MemberStatus::Online {})) ||
                            self.active.iter().any(|(id, active)| now >= active.deadline && projection.call(id).is_some_and(|call|
                                &call.start.member_id == *target && matches!(call.start.purpose, GroupCallPurpose::ConsultAnswer { question_sequence } if question_sequence == sequence))) ||
                            projection.calls().any(|c| &c.start.member_id == *target && c.settlement.is_some() &&
                                matches!(c.start.purpose, GroupCallPurpose::ConsultAnswer { question_sequence } if question_sequence == sequence)))
                };
                room.members
                    .iter()
                    .filter(|member| {
                        matches!(member.status, MemberStatus::Online {}) && engine(&member.profile.member_id).is_some()
                            && ready(&member.profile.member_id) && if route {
                                if let Some(answer) = chair_answer.as_ref() {
                                    (answer.content.markdown.trim() == "ANSWER" && &member.profile.member_id == room.consultation_answerer()) ||
                                    (room.phase == GroupPhase::Configuring && tasks.iter().any(|(id, task)| **id == member.profile.member_id && !task.is_empty()))
                                } else { member.profile.member_id == room.author }
                            } else { consult::addressed(room, &asked.targets, &member.profile.member_id) }
                    })
                    .map(|member| &member.profile.member_id)
                    .find(|member| !attempted(sequence, member) && self.worker_slot_available(member, asked.meeting_follow_up, local_reply && *member == &room.author))
                    .map(|member| (sequence, member.clone()))
            });
        let Some((question_sequence, answerer)) = next else {
            return Ok(None);
        };
        let Some(engine) = engine(&answerer) else {
            return Ok(None);
        };
        let mut start = self.make_start(
            &answerer,
            GroupCallPurpose::ConsultAnswer { question_sequence },
            None,
        )?;
        // The answer reads the record as it is now, not the input a parallel phase froze.
        start.snapshot = self.current_snapshot();
        self.launch(expected, at_ms, now, start, None, Some(engine))
            .map(Some)
    }

    /// The room as it stands, for work that reads the whole current record.
    pub(super) fn current_snapshot(&self) -> GroupPhaseSnapshot {
        let room = self.projection().room().unwrap();
        GroupPhaseSnapshot {
            phase: room.phase,
            charter_revision: room.charter_revision,
            phase_generation: room.phase_generation,
            input_event_watermark: self.projection().applied_through(),
        }
    }
}
