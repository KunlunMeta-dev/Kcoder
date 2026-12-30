use super::*;
use crate::group_chat::floor::{FloorDecision, FloorRuntime, pending_user_mentions};
use kcoder_state::group_chat::GroupMessage;
use kcoder_types::group_chat::{
    GroupMemberId, GroupResponseEffect, QuietCancelReason, QuietCancelled,
};

impl GroupRoomDriver {
    pub(super) fn discussion<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        if let Some(step) = self.maybe_summarize(expected, at_ms, now, &engine)? {
            return Ok(step);
        }
        if self.projection().pending_user_question().is_some()
            && self
                .projection()
                .room()
                .is_some_and(|room| room.floor.holder.is_none())
        {
            return Ok(self.idle(None));
        }
        if let Some(step) = self.maybe_converge(expected, at_ms, now, &engine)? {
            return Ok(step);
        }
        let time = self.floor_time(now);
        let room = self.projection().room().unwrap();
        let floor = &room.floor;
        self.quiet_timer = match floor.quiet.as_ref() {
            Some(quiet)
                if self.quiet_timer.is_some_and(|timer| {
                    timer.started_at_sequence == quiet.started_at_sequence
                }) =>
            {
                self.quiet_timer
            }
            Some(quiet) => Some(QuietTimer {
                started_at_sequence: quiet.started_at_sequence,
                started_at: time,
            }),
            None => None,
        };
        let mut mentions = Vec::new();
        for message in self.projection().messages() {
            if let GroupMessage::User(user) = message {
                mentions.extend(
                    pending_user_mentions(self.projection(), user.sequence)
                        .map_err(GroupCommandError::from)?,
                );
            }
        }
        let bid_retries = self.discussion_retries(now, true);
        // An unanswered bid with an active retry remains eligible inside this window.
        // Keep the original requested set for expiry, recovery and fairness.
        let retry_window = self.bid_window.as_ref().map(|window| {
            let mut window = window.clone();
            for member in bid_retries.keys() {
                window.requested.remove(member);
            }
            window
        });
        let runtime = FloorRuntime {
            now: time,
            bid_window: retry_window.as_ref(),
            quiet_timer: self.quiet_timer,
            last_typing: self.last_typing,
            user_mentions: &mentions,
        };
        match self.coordinator.discussion(expected, at_ms, &runtime)? {
            GroupDiscussionStep::Finish(step) => {
                if let Some(append) = step.append {
                    return self.record(append);
                }
                if let Decision::Drain(requirement) = step.proposal.decision {
                    for id in requirement.calls {
                        if let Some(active) = self.active.get_mut(&id) {
                            cancel(active, Cancel::StepAdvanced);
                        }
                    }
                }
                Ok(self.idle(None))
            }
            GroupDiscussionStep::Floor {
                append: Some(append),
                ..
            } => self.record(append),
            GroupDiscussionStep::Floor {
                proposal,
                append: None,
            } => match proposal.decision {
                FloorDecision::OpenBidWindow {
                    round_sequence,
                    bid_generation,
                    ..
                } => {
                    let mut requested = self
                        .bid_window
                        .take()
                        .filter(|window| {
                            window.round_sequence == round_sequence
                                && window.bid_generation == bid_generation
                        })
                        .map(|window| window.requested)
                        .unwrap_or_default();
                    // Reopening a room loses the monotonic timer, not the durable
                    // result. Completed bids and timeouts have both used their slot.
                    for call in self.projection().calls() {
                        if call.start.purpose
                            == (GroupCallPurpose::FloorBid {
                                round_sequence,
                                bid_generation,
                            })
                            && call.start.snapshot.phase_generation
                                == self.projection().room().unwrap().phase_generation
                            && call.settlement.as_ref().is_some_and(|end| {
                                matches!(
                                    end.settled.outcome,
                                    GroupCallOutcome::Submitted | GroupCallOutcome::Timeout
                                )
                            })
                        {
                            requested.insert(call.start.member_id.clone());
                        }
                    }
                    self.bid_window = Some(BidWindow {
                        round_sequence,
                        bid_generation,
                        opened_at: time,
                        requested,
                    });
                    Ok(GroupDriverStep::Progress)
                }
                FloorDecision::RequestBids {
                    round_sequence,
                    bid_generation,
                    members,
                } => {
                    let room = self.projection().room().unwrap();
                    let window = self.bid_window.as_ref().expect("bid request has a window");
                    let deadline = self
                        .clock_origin
                        .checked_add(Duration::from_millis(
                            window
                                .opened_at
                                .millis()
                                .saturating_add(room.policy.bid_window_ms),
                        ))
                        .ok_or(GroupCommandError::InvalidState(
                            "group bid deadline overflow",
                        ))?;
                    let mut wake_at = deadline;
                    for member in members {
                        let retry = bid_retries.get(&member);
                        if let Some((_, retry)) = retry
                            && now < retry.ready_at
                        {
                            wake_at = wake_at.min(retry.ready_at);
                            continue;
                        }
                        if !self.has_capacity(&member) {
                            continue;
                        }
                        let purpose = GroupCallPurpose::FloorBid {
                            round_sequence,
                            bid_generation,
                        };
                        let retry_of = retry
                            .map(|(id, _)| id.clone())
                            .or_else(|| self.resumed_bid_retry(&member, &purpose));
                        let start = self.make_start(&member, purpose, retry_of)?;
                        let id = start.call_id.clone();
                        let step = self.launch(
                            expected,
                            at_ms,
                            now,
                            start,
                            Some(
                                retry
                                    .and_then(|(_, retry)| retry.deadline)
                                    .unwrap_or(deadline)
                                    .min(deadline),
                            ),
                            engine(&member),
                        )?;
                        if self.active.contains_key(&id) {
                            self.bid_window.as_mut().unwrap().requested.insert(member);
                        }
                        return Ok(step);
                    }
                    Ok(self.idle(Some(wake_at)))
                }
                FloorDecision::Held { grant } => {
                    let purpose = GroupCallPurpose::Speak {
                        floor_token: grant.token.clone(),
                    };
                    let previous = self
                        .projection()
                        .calls()
                        .filter(|call| call.start.purpose == purpose)
                        .max_by_key(|call| call.started_sequence);
                    let mut retry = None;
                    if let Some(call) = previous {
                        if !call.is_settled() {
                            return Ok(self.idle(None));
                        }
                        retry = self.discussion_retries(now, false).remove(&grant.member_id);
                        let Some((_, timing)) = retry.as_ref() else {
                            return self.append(
                                expected,
                                at_ms,
                                GroupEvent::FloorRevoked(FloorRevoked {
                                    token: grant.token,
                                    member_id: grant.member_id,
                                    reason: FloorRevokeReason::Timeout,
                                }),
                            );
                        };
                        if now < timing.ready_at {
                            return Ok(self.idle(Some(timing.ready_at)));
                        }
                    }
                    if !self.has_capacity(&grant.member_id) {
                        return Ok(self.idle(retry.and_then(|(_, timing)| timing.deadline)));
                    }
                    let (previous, deadline) =
                        retry.map_or((None, None), |(id, timing)| (Some(id), timing.deadline));
                    let start = self.make_start(&grant.member_id, purpose, previous)?;
                    self.launch(
                        expected,
                        at_ms,
                        now,
                        start,
                        deadline,
                        engine(&grant.member_id),
                    )
                }
                FloorDecision::AwaitBids { deadline, .. }
                | FloorDecision::QuietCounting { deadline } => Ok(self.idle(
                    self.clock_origin
                        .checked_add(Duration::from_millis(deadline.millis())),
                )),
                // The coordinator finishes an exhausted round unless a user
                // question is open. A reply or skip wakes that room again.
                FloorDecision::Stalled { pending, .. } if pending.is_empty() => Ok(self.idle(None)),
                FloorDecision::TimingInvalid { .. } => {
                    self.bid_window = None;
                    self.last_typing = None;
                    if self.quiet_timer.take().is_some() {
                        let round_sequence = self.projection().room().unwrap().floor.round_sequence;
                        return self.append(
                            expected,
                            at_ms,
                            GroupEvent::QuietCancelled(QuietCancelled {
                                round_sequence,
                                reason: QuietCancelReason::UserAction,
                            }),
                        );
                    }
                    Ok(GroupDriverStep::Progress)
                }
                _ => Ok(self.idle(None)),
            },
        }
    }

    fn resumed_bid_retry(
        &self,
        member: &GroupMemberId,
        purpose: &GroupCallPurpose,
    ) -> Option<GroupCallId> {
        let projection = self.projection();
        let room = projection.room()?;
        let (resumed, _) = projection.last_resumed()?;
        let previous = projection
            .calls()
            .filter(|call| {
                &call.start.member_id == member
                    && &call.start.purpose == purpose
                    && call.start.snapshot.phase_generation == room.phase_generation
                    && call.start.snapshot.charter_revision == room.charter_revision
            })
            .max_by_key(|call| call.started_sequence)?;
        let end = previous.settlement.as_ref()?;
        // A new owner has no former monotonic deadline. An explicit resume may
        // retry a confirmed cancellation in this bid window, retaining its chain.
        (end.sequence < resumed
            && end.settled.outcome == GroupCallOutcome::Cancelled
            && end.settled.response_effect == Some(GroupResponseEffect::NotCounted)
            && matches!(
                end.settled.cancel_reason,
                Some(Cancel::RoomPaused | Cancel::HostRestarted)
            ))
        .then(|| previous.start.call_id.clone())
    }

    fn discussion_retries(
        &self,
        now: Instant,
        bids: bool,
    ) -> BTreeMap<GroupMemberId, (GroupCallId, Retry)> {
        let projection = self.projection();
        let room = projection.room().expect("discussion requires a room");
        self.retries
            .iter()
            .filter_map(|(id, timing)| {
                let call = projection.call(id)?;
                let start = &call.start;
                if !call.is_settled()
                    || timing.deadline.is_none_or(|deadline| deadline <= now)
                    || start.snapshot.phase_generation != room.phase_generation
                    || start.snapshot.charter_revision != room.charter_revision
                    || !room.members.iter().any(|member| {
                        member.profile.member_id == start.member_id
                            && matches!(member.status, MemberStatus::Online {})
                    })
                {
                    return None;
                }
                let current = match &start.purpose {
                    GroupCallPurpose::FloorBid {
                        round_sequence,
                        bid_generation,
                    } if bids => {
                        *round_sequence == room.floor.round_sequence
                            && *bid_generation == room.floor.bid_generation
                    }
                    GroupCallPurpose::Speak { floor_token } if !bids => room
                        .floor
                        .holder
                        .as_ref()
                        .is_some_and(|grant| &grant.token == floor_token),
                    _ => false,
                };
                current.then(|| (start.member_id.clone(), (id.clone(), *timing)))
            })
            .collect()
    }
}
